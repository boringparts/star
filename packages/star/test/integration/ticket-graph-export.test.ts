import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  archiveExportOutputSchema,
  archiveExportRecordSchema,
  hubExecutionEventsPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  ledgerPageResponseSchema,
  turnsPageResponseSchema,
} from "@star/protocol";
import { deliverArchiveExportBundleToDirectory } from "@star/protocol/export-delivery";

import { createStarClient } from "../../src/client/index.ts";
import { createStarTicketsClient } from "../../src/tickets/index.ts";
import {
  assertHubProtocolV2,
  createHubReadClient,
} from "../support/hub-api-helper.ts";
import { packageRoot, withIsolatedTestEnv } from "../support/test-harness.ts";

const STAR_CLI_PATH = path.join(packageRoot, "src/cli.ts");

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

void describe("ticket 25: real node to offline star-hub tickets export --include-write-turns", () => {
  void it("archives one turn writing four tickets plus a read-only same-session turn and manual ticket, stops the node, exports offline via unified tickets export with includeWriteTurns=true without duplicating usage or pulling review turn, and protects existing exports", async (t) => {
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
        const issuesDir = path.join(projectDir, "issues");
        mkdirSync(issuesDir, { recursive: true });
        for (const id of ["01", "02", "03", "04", "05"]) {
          writeFileSync(
            path.join(issuesDir, `${id}.md`),
            `---\nid: "${id}"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket ${id}\n`,
            "utf8",
          );
        }

        const hub = await startBuiltHubServer({
          dbPath: path.join(ctx.rootDir, "hub-v3.sqlite"),
          ingestToken: INGEST_TOKEN,
          readToken: READ_TOKEN,
        });

        try {
          const starClient = createStarClient({
            cwd: ctx.repoDir,
            env: cleanEnv,
          });
          await starClient.configureNode({
            hubUrl: `${hub.baseUrl}/`,
            ingestToken: INGEST_TOKEN,
          });

          const tickets = createStarTicketsClient({
            cwd: projectDir,
            env: cleanEnv,
          });
          const graph = await tickets.initGraph({
            configPath,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          });

          // Manual ticket update outside any session (no ticketChangeOrigin).
          await tickets.updateTicketStatus({
            configPath,
            ticketIds: ["05"],
            status: "in_progress",
          });

          const statusOutFile = path.join(outDir, "status-write.json");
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
                      "status",
                      "01",
                      "02",
                      "03",
                      "04",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    outputFile: statusOutFile,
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
          const statusResult = JSON.parse(
            readFileSync(statusOutFile, "utf8"),
          ) as {
            readonly status: number;
            readonly stderr: string;
          };
          assert.equal(statusResult.status, 0, statusResult.stderr);

          const reviewRun = await starClient.sendTurnAndWait({
            sessionId: writeRun.session.sessionId,
            prompt: "READ_ONLY_REVIEW_01_04",
          });
          assert.equal(reviewRun.turn.status, "completed");

          const hubRead = createHubReadClient(hub.baseUrl, READ_TOKEN);

          await waitFor(
            async () => {
              const res = await hubRead.api.v2["ticket-history"].$get({
                query: { originTurnId: writeRun.turn.turnId },
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const page = hubTicketHistoryPageResponseSchema.parse(
                await res.json(),
              );
              const writtenCount = page.items.reduce(
                (acc, obs) => acc + obs.items.length,
                0,
              );
              return writtenCount === 4 ? page : undefined;
            },
            15_000,
            "four written ticket changes synced",
          );

          await waitFor(
            async () => {
              const res = await hubRead.api.v2["ticket-history"].$get({
                query: { ticketGraphId: graph.ticketGraphId },
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const obs = hubTicketHistoryPageResponseSchema.parse(
                await res.json(),
              );
              return obs.items.length >= 3 ? obs : undefined;
            },
            15_000,
            "init + manual + batch observations synced",
          );

          await waitFor(
            async () => {
              const res = await hubRead.api.v2.sessions[
                ":sessionId"
              ].turns.$get({
                param: { sessionId: writeRun.session.sessionId },
                query: {},
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const page = turnsPageResponseSchema.parse(await res.json());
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
              const res = await hubRead.api.v2.turns[":turnId"].ledger.$get({
                param: { turnId: writeRun.turn.turnId },
                query: {},
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const body = ledgerPageResponseSchema.parse(await res.json());
              return body.items.length === 1 ? true : undefined;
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
          const exportHttp = await hubRead.api.v2.export.tickets.$get({
            query: {
              ticketGraphId: graph.ticketGraphId,
              includeWriteTurns: "true",
            },
          });
          assertHubProtocolV2(exportHttp);
          assert.equal(exportHttp.status, 200);
          assert.ok(exportHttp.body !== null);
          const fetchAttachment = async (att: {
            readonly attachmentId: string;
            readonly byteLength?: number | undefined;
            readonly sha256?: string | undefined;
          }) => {
            const attRes = await hubRead.api.v2.attachments[
              ":attachmentId"
            ].$get({ param: { attachmentId: att.attachmentId } });
            assertHubProtocolV2(attRes);
            if (attRes.status !== 200 || attRes.body === null) {
              throw new Error(
                `Failed fetching attachment ${att.attachmentId}: HTTP ${String(attRes.status)}`,
              );
            }
            return {
              bytes: attRes.body,
              ...(att.byteLength !== undefined
                ? { byteLength: att.byteLength }
                : {}),
              ...(att.sha256 !== undefined ? { sha256: att.sha256 } : {}),
            };
          };
          const summary = archiveExportOutputSchema.parse(
            await deliverArchiveExportBundleToDirectory({
              stream: exportHttp.body,
              outputDir: exportDir,
              exportKind: "ticket_graph",
              cwd: ctx.rootDir,
              fetchAttachment,
            }),
          );
          assert.equal(summary.exportKind, "ticket_graph");

          // Second export to same dir is rejected without modifying existing files.
          const originalArchive = readFileSync(
            path.join(exportDir, "archive.jsonl"),
            "utf8",
          );
          const collideHttp = await hubRead.api.v2.export.tickets.$get({
            query: {
              ticketGraphId: graph.ticketGraphId,
              includeWriteTurns: "true",
            },
          });
          assertHubProtocolV2(collideHttp);
          assert.equal(collideHttp.status, 200);
          assert.ok(collideHttp.body !== null);
          await assert.rejects(
            () =>
              deliverArchiveExportBundleToDirectory({
                stream: collideHttp.body!,
                outputDir: exportDir,
                exportKind: "ticket_graph",
                cwd: ctx.rootDir,
                fetchAttachment,
              }),
            (error: unknown) =>
              typeof error === "object" &&
              error !== null &&
              (error as { readonly code?: string }).code ===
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
          const reviewEventsRes = await hubRead.api.v2["execution-events"].$get(
            {
              query: { turnId: reviewRun.turn.turnId },
            },
          );
          assertHubProtocolV2(reviewEventsRes);
          assert.equal(reviewEventsRes.status, 200);
          const reviewEvents = hubExecutionEventsPageResponseSchema.parse(
            await reviewEventsRes.json(),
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
