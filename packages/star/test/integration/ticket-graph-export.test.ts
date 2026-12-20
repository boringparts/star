import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  archiveExportOutputSchema,
  archiveExportRecordSchema,
  hubExecutionEventsPageResponseSchema,
  hubOriginTicketChangesPageResponseSchema,
  hubTicketObservationsPageResponseSchema,
  turnsPageResponseSchema,
} from "@star/protocol";

import { createStarClient } from "../../src/client/index.ts";
import { createTicketsClient } from "../../src/tickets/index.ts";
import { packageRoot, withIsolatedTestEnv } from "../support/test-harness.ts";

const execFileAsync = promisify(execFile);

const STAR_CLI_PATH = path.join(packageRoot, "src/cli.ts");
const STAR_HUB_CLI_PATH = fileURLToPath(
  new URL("../../../star-hub/src/cli.ts", import.meta.url),
);

const CLI_PREFIX = [
  "--disable-warning=ExperimentalWarning",
  "--conditions=source",
  STAR_CLI_PATH,
];

const INGEST_TOKEN = "tok_ingest_ticket25_secret";
const READ_TOKEN = "tok_read_ticket25_secret";

function stripManagedAndHubEnv(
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
    stop: async () => {
      server.stdout?.destroy();
      server.stderr?.destroy();
      if (server.exitCode === null && server.signalCode === null) {
        server.kill("SIGTERM");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            server.kill("SIGKILL");
            resolve();
          }, 3_000);
          server.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

async function runNodeCli(options: {
  readonly entry: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  try {
    const res = await execFileAsync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        options.entry,
        ...options.args,
      ],
      {
        cwd: options.cwd,
        env: { ...options.env } as NodeJS.ProcessEnv,
        timeout: 30_000,
      },
    );
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (error) {
    const err = error as {
      readonly code?: unknown;
      readonly stdout?: unknown;
      readonly stderr?: unknown;
    };
    return {
      code: typeof err.code === "number" ? err.code : 1,
      stdout: typeof err.stdout === "string" ? err.stdout : "",
      stderr: typeof err.stderr === "string" ? err.stderr : "",
    };
  }
}

async function waitFor<T>(
  fn: () => Promise<T | undefined>,
  timeoutMs = 15_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) {
        return value;
      }
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const lastErrorMsg =
    lastError instanceof Error
      ? lastError.message
      : lastError !== undefined
        ? JSON.stringify(lastError)
        : undefined;
  throw new Error(
    `Timed out waiting for ${label}${lastErrorMsg !== undefined ? `: ${lastErrorMsg}` : ""}`,
  );
}

void describe("ticket 25: real node to offline star-hub tickets export-graph", () => {
  void it("archives one turn writing four tickets plus a read-only same-session turn and manual ticket, stops the node, exports offline via star-hub tickets export-graph without duplicating usage or pulling review turn, and protects existing exports", async (t) => {
    await withIsolatedTestEnv(
      t,
      { extraEnv: { STAR_HUB_SYNC_INTERVAL_MS: "100" } },
      async (ctx) => {
        const cleanEnv = stripManagedAndHubEnv(ctx.env);
        const projectDir = path.join(ctx.rootDir, "graph-export-project");
        const outDir = path.join(ctx.rootDir, "cmd-outs");
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        const configPath = path.join(projectDir, "star-tickets.json");
        const batchPath = path.join(projectDir, "batch.json");

        writeFileSync(
          batchPath,
          JSON.stringify({
            tickets: [
              { id: "01", status: "open", body: "# Ticket 01\n" },
              { id: "02", status: "open", body: "# Ticket 02\n" },
              { id: "03", status: "open", body: "# Ticket 03\n" },
              { id: "04", status: "open", body: "# Ticket 04\n" },
            ],
          }),
          "utf8",
        );

        const hub = await startBuiltHubServer({
          dbPath: path.join(ctx.rootDir, "hub-v2.sqlite"),
          ingestToken: INGEST_TOKEN,
          readToken: READ_TOKEN,
        });
        const readEnv = {
          STAR_HUB_READ_URL: hub.baseUrl,
          STAR_HUB_READ_TOKEN: READ_TOKEN,
        };

        try {
          const starClient = createStarClient({
            cwd: ctx.repoDir,
            env: cleanEnv,
          });
          await starClient.configureNode({
            hubUrl: `${hub.baseUrl}/`,
            ingestToken: INGEST_TOKEN,
          });

          const tickets = createTicketsClient({
            cwd: projectDir,
            env: cleanEnv,
          });
          const graph = await tickets.initGraph({
            configPath,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          });

          // Manual ticket written outside any session (no ticketChangeOrigin).
          await tickets.createTicket({
            configPath,
            id: "05",
            status: "open",
            body: "# Manual Ticket 05\n",
          });

          const batchOutFile = path.join(outDir, "batch-write.json");
          ctx.writeFakeConfig({
            harnessVersion: "0.9.1",
            authenticated: true,
            models: [
              {
                model: "acme/graph-model",
                provider: "acme",
                displayName: "graph-model",
                supportedEfforts: ["low", "medium", "high"],
                defaultEffort: "medium",
              },
            ],
            turns: [
              {
                matchPromptIncludes: "WRITE_FOUR_TICKETS",
                resultText: "wrote 01..04",
                usage: {
                  inputTokens: 150,
                  outputTokens: 0,
                  cachedReadTokens: 20,
                  totalTokens: 170,
                },
                resultMeta: {
                  "minimax-code/turn": { usageIncomplete: true },
                },
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "batch",
                      "--config",
                      configPath,
                      "--input",
                      batchPath,
                    ],
                    outputFile: batchOutFile,
                  },
                ],
              },
              {
                matchPromptIncludes: "READ_ONLY_REVIEW_01_04",
                resultText: "reviewed 01 02 03 04 without writing",
                usage: {
                  inputTokens: 999,
                  outputTokens: 100,
                },
              },
            ],
          });

          const writeRun = await starClient.invokeAndWait({
            harness: "mcode",
            model: "acme/graph-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
            prompt: "WRITE_FOUR_TICKETS",
          });
          assert.equal(writeRun.turn.status, "completed");
          const batchStatus = JSON.parse(
            readFileSync(batchOutFile, "utf8"),
          ) as {
            readonly status: number;
            readonly stderr: string;
          };
          assert.equal(batchStatus.status, 0, batchStatus.stderr);

          const reviewRun = await starClient.sendTurnAndWait({
            sessionId: writeRun.session.sessionId,
            prompt: "READ_ONLY_REVIEW_01_04",
          });
          assert.equal(reviewRun.turn.status, "completed");

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["ticket-changes", writeRun.turn.turnId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              const page = hubOriginTicketChangesPageResponseSchema.parse(
                (JSON.parse(res.stdout) as { data: unknown }).data,
              );
              return page.totalCount === 4 ? page : undefined;
            },
            15_000,
            "four written ticket changes synced",
          );

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: [
                  "tickets",
                  "observations",
                  "--graph",
                  graph.ticketGraphId,
                ],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              const obs = hubTicketObservationsPageResponseSchema.parse(
                (JSON.parse(res.stdout) as { data: unknown }).data,
              );
              return obs.items.length >= 3 ? obs : undefined;
            },
            15_000,
            "init + manual + batch observations synced",
          );

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["turns", writeRun.session.sessionId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              const page = turnsPageResponseSchema.parse(
                (JSON.parse(res.stdout) as { data: unknown }).data,
              );
              const bothDone =
                page.items.some(
                  (turn) =>
                    turn.turnId === writeRun.turn.turnId &&
                    turn.status === "completed",
                ) &&
                page.items.some(
                  (turn) =>
                    turn.turnId === reviewRun.turn.turnId &&
                    turn.status === "completed",
                );
              return bothDone ? page : undefined;
            },
            15_000,
            "both turns completed on Hub",
          );

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["ledger", writeRun.turn.turnId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              const body = JSON.parse(res.stdout) as {
                readonly data: { readonly items: readonly unknown[] };
              };
              return body.data.items.length === 1 ? true : undefined;
            },
            15_000,
            "write turn usage ledger synced",
          );

          await starClient.closeSession({
            sessionId: writeRun.session.sessionId,
          });
          await starClient.stopDaemon();

          // Export graph while source node is stopped.
          const exportDir = path.join(ctx.rootDir, "offline-export");
          mkdirSync(exportDir);
          writeFileSync(path.join(exportDir, "notes.txt"), "keep", "utf8");
          const exportRun = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: [
              "tickets",
              "export-graph",
              graph.ticketGraphId,
              "--out",
              exportDir,
            ],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(exportRun.code, 0, exportRun.stderr);
          const summary = archiveExportOutputSchema.parse(
            (JSON.parse(exportRun.stdout) as { data: unknown }).data,
          );
          assert.equal(summary.exportKind, "ticket_graph");

          // Second export to same dir is rejected without modifying existing files.
          const originalArchive = readFileSync(
            path.join(exportDir, "archive.jsonl"),
            "utf8",
          );
          const collideRun = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: [
              "tickets",
              "export-graph",
              graph.ticketGraphId,
              "--out",
              exportDir,
            ],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(collideRun.code, 1);
          assert.equal(
            (
              JSON.parse(collideRun.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "EXPORT_DESTINATION_EXISTS",
          );
          assert.equal(
            readFileSync(path.join(exportDir, "archive.jsonl"), "utf8"),
            originalArchive,
          );
          assert.equal(
            readFileSync(path.join(exportDir, "notes.txt"), "utf8"),
            "keep",
          );

          // Excluded read-only review turn remains reachable via execution-events.
          const reviewEventsRun = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["execution-events", "--turn", reviewRun.turn.turnId],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(reviewEventsRun.code, 0, reviewEventsRun.stderr);
          const reviewEvents = hubExecutionEventsPageResponseSchema.parse(
            (JSON.parse(reviewEventsRun.stdout) as { data: unknown }).data,
          );
          assert.ok(
            reviewEvents.items.some((e) => e.turnId === reviewRun.turn.turnId),
          );

          // Stop Hub and verify moved export offline line-by-line.
          await hub.stop();
          const movedDir = path.join(ctx.rootDir, "offline-export-moved");
          renameSync(exportDir, movedDir);
          const records = readFileSync(
            path.join(movedDir, "archive.jsonl"),
            "utf8",
          )
            .trim()
            .split("\n")
            .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));

          const batchWritten = records.filter(
            (
              r,
            ): r is Extract<
              (typeof records)[number],
              { readonly recordType: "ticket_change" }
            > =>
              r.recordType === "ticket_change" &&
              r.fileState === "written" &&
              r.ticketChangeOrigin?.turnId === writeRun.turn.turnId,
          );
          assert.deepStrictEqual(
            batchWritten
              .map((r) => r.ticketId)
              .toSorted((left, right) => left.localeCompare(right)),
            ["01", "02", "03", "04"],
          );
          const manual05 = records.find(
            (
              r,
            ): r is Extract<
              (typeof records)[number],
              { readonly recordType: "ticket_change" }
            > => r.recordType === "ticket_change" && r.ticketId === "05",
          );
          assert.ok(manual05 !== undefined);
          assert.equal(manual05.ticketChangeOrigin, undefined);

          // Only writeRun turn included; read-only review turn excluded.
          const exportedTurns = records.filter((r) => r.recordType === "turn");
          assert.deepStrictEqual(
            exportedTurns.map((turn) => turn.turnId),
            [writeRun.turn.turnId],
          );
          const turnObs = records.filter(
            (r) => r.recordType === "turn_observation",
          );
          assert.ok(
            turnObs.length >= 2,
            `Expected at least 2 turn_observation records (running + completed), got ${String(turnObs.length)}`,
          );
          assert.ok(turnObs.some((o) => o.status === "running"));
          assert.ok(turnObs.some((o) => o.status === "completed"));

          // Usage ledger strictly appears once across all 4 tickets, preserving zero/missing fields.
          const ledgers = records.filter(
            (r) => r.recordType === "usage_ledger",
          );
          assert.equal(ledgers.length, 1);
          assert.equal(ledgers[0]?.turnId, writeRun.turn.turnId);
          assert.equal(ledgers[0]?.tokens?.inputTokens, 150);
          assert.equal(ledgers[0]?.tokens?.outputTokens, 0);
          assert.equal(ledgers[0]?.tokens?.cachedInputTokens, 20);
          assert.equal(ledgers[0]?.tokens?.reasoningOutputTokens, undefined);
          assert.equal(ledgers[0]?.cost, undefined);
          assert.equal(ledgers[0]?.usageIncomplete, true);
        } finally {
          await hub.stop();
        }
      },
    );
  });
});
