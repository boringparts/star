import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
} from "@star/protocol";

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

const INGEST_TOKEN = "tok_ingest_ticket23_secret";
const READ_TOKEN = "tok_read_ticket23_secret";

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

async function createControllableHubProxy(upstreamBaseUrl: string): Promise<{
  readonly url: string;
  readonly setMode: (mode: "ok" | "offline") => void;
  readonly close: () => Promise<void>;
}> {
  let mode: "ok" | "offline" = "ok";
  const server = http.createServer(async (req, res) => {
    if (mode === "offline") {
      req.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const bodyBytes = Buffer.concat(chunks);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string" && k.toLowerCase() !== "host") {
        headers.set(k, v);
      }
    }
    const upstream = await fetch(`${upstreamBaseUrl}${req.url ?? "/"}`, {
      method: req.method ?? "GET",
      headers,
      ...(bodyBytes.byteLength > 0 && req.method !== "GET"
        ? { body: bodyBytes }
        : {}),
    });
    res.writeHead(
      upstream.status,
      Object.fromEntries(upstream.headers.entries()),
    );
    res.end(Buffer.from(await upstream.arrayBuffer()));
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");

  return {
    url: `http://127.0.0.1:${String(addr.port)}`,
    setMode(next) {
      mode = next;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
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

function readCapturedStatus(filePath: string): {
  readonly status: number;
  readonly stderr: string;
} {
  return JSON.parse(readFileSync(filePath, "utf8")) as {
    readonly status: number;
    readonly stderr: string;
  };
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

void describe("ticket 23: write-origin Hub archiving and bidirectional queries", () => {
  void it("archives bidirectional ticketChangeOrigin without nested dispatch, handles delayed delivery, preserves verbatim transcript text without inferring origin, excludes non-write ops, and reads back after node stop", async (t) => {
    await withIsolatedTestEnv(
      t,
      { extraEnv: { STAR_HUB_SYNC_INTERVAL_MS: "100" } },
      async (ctx) => {
        const cleanEnv = stripManagedAndHubEnv(ctx.env);
        const projectDir = path.join(ctx.rootDir, "tickets-project");
        const outDir = path.join(ctx.rootDir, "out");
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        const configPath = path.join(projectDir, "star-tickets.json");

        const hub = await startBuiltHubServer({
          dbPath: path.join(ctx.rootDir, "hub-v3.sqlite"),
          ingestToken: INGEST_TOKEN,
          readToken: READ_TOKEN,
        });
        const proxy = await createControllableHubProxy(hub.baseUrl);

        try {
          const starClient = createStarClient({
            cwd: ctx.repoDir,
            env: cleanEnv,
          });
          await starClient.configureNode({
            hubUrl: `${proxy.url}/`,
            ingestToken: INGEST_TOKEN,
          });

          const issuesDir = path.join(projectDir, "issues");
          mkdirSync(issuesDir, { recursive: true });
          const tickets = createStarTicketsClient({
            cwd: projectDir,
            env: cleanEnv,
          });
          const graph = await tickets.initGraph({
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
            path.join(issuesDir, "04.md"),
            '---\nid: "04"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 04 Review Only\n\nMentioned in prompt and tool output only.\n',
            "utf8",
          );
          writeFileSync(
            path.join(issuesDir, "07.md"),
            '---\nid: "07"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 07 Initial\n\nInitial version.\n',
            "utf8",
          );
          writeFileSync(
            path.join(issuesDir, "08.md"),
            '---\nid: "08"\nstatus: "open"\nblocked_by: ["07"]\n---\n\n# Ticket 08 Written By Unauth Turn\n',
            "utf8",
          );

          const pastedTicketText =
            '---\nid: "04"\nstatus: "open"\nblocked_by: []\n---\n\n# Pasted Ticket 04 Verbatim\n\nExact prompt text with https://example.invalid/pasted\n';
          const toolOutputTicketText =
            '---\nid: "04"\nstatus: "open"\nblocked_by: []\n---\n\n# Tool Output Ticket 04 Verbatim\n\nExact tool output with https://example.invalid/tool\n';

          const outs = {
            list: path.join(outDir, "list.json"),
            check: path.join(outDir, "check.json"),
            history: path.join(outDir, "history.json"),
            status07: path.join(outDir, "status-07.json"),
            status07Noop: path.join(outDir, "status-07-noop.json"),
            status08: path.join(outDir, "status-08.json"),
            sync: path.join(outDir, "sync.json"),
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
                matchPromptIncludes: "WRITE_07_AND_ECHO_04",
                observedTarget: {
                  provider: "acme",
                  model: "acme/shared-model",
                  effort: "medium",
                },
                resultText: "done-write-07",
                writeFile: {
                  relativePath: "src/only-code.ts",
                  content: "export const touched = true;\n",
                },
                updates: [
                  {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc_read_04",
                    title: "read_ticket_04",
                    kind: "read",
                    status: "completed",
                    rawOutput: { content: toolOutputTicketText },
                  },
                ],
                runCommands: [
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
                      "history",
                      "--config",
                      configPath,
                    ],
                    outputFile: outs.history,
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
                      "status",
                      "07",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    outputFile: outs.status07Noop,
                  },
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "status",
                      "08",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    outputFile: outs.status08,
                  },
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "sync",
                      "--config",
                      configPath,
                    ],
                    outputFile: outs.sync,
                  },
                ],
              },
              {
                matchPromptIncludes: "CODE_ONLY_MENTION_04",
                resultText: "code-only-done",
                writeFile: {
                  relativePath: "src/unrelated.ts",
                  content: "export const mention04 = '04';\n",
                },
              },
            ],
          });

          // AC 3: Simulate temporary Hub outage while the turn executes so both sides lag and sync later.
          proxy.setMode("offline");

          const writerPrompt = `WRITE_07_AND_ECHO_04: please review 04 and update 07.\n${pastedTicketText}`;
          const writerRun = await starClient.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
            prompt: writerPrompt,
          });
          assert.equal(writerRun.session.allowNestedDispatch, false);
          assert.equal(writerRun.session.archiveMode, "hub");
          assert.equal(writerRun.turn.status, "completed");

          for (const [label, file] of Object.entries(outs)) {
            const res = readCapturedStatus(file);
            assert.equal(res.status, 0, `${label} failed: ${res.stderr}`);
          }

          // Second turn only mentions 04 and writes code (no ticket writes).
          const codeOnlyRun = await starClient.sendTurnAndWait({
            sessionId: writerRun.session.sessionId,
            prompt: "CODE_ONLY_MENTION_04: reference ticket 04 only.",
          });
          assert.equal(codeOnlyRun.turn.status, "completed");

          // Restore Hub connectivity so delayed facts deliver.
          proxy.setMode("ok");

          const writerSessionId = writerRun.session.sessionId;
          const writerTurnId = writerRun.turn.turnId;
          const hubRead = createHubReadClient(hub.baseUrl, READ_TOKEN);

          await waitFor(
            async () => {
              const res = await hubRead.api.v2["ticket-history"].$get({
                query: { originTurnId: writerTurnId },
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const parsed = hubTicketHistoryPageResponseSchema.parse(
                await res.json(),
              );
              const count = parsed.items.reduce(
                (acc, obs) => acc + obs.items.length,
                0,
              );
              return count >= 2 ? parsed : undefined;
            },
            15_000,
            "delayed ticket history origin sync",
          );

          await waitFor(
            async () => {
              const res = await hubRead.api.v2.turns[":turnId"].transcript.$get(
                {
                  param: { turnId: writerTurnId },
                  query: {},
                },
              );
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const page = transcriptPageResponseSchema.parse(await res.json());
              return page.items.length >= 2 ? page : undefined;
            },
            15_000,
            "writer turn transcript sync",
          );

          // Wait for forked graph observation and codeOnlyRun turn to land as well.
          await waitFor(
            async () => {
              const res = await hubRead.api.v2["ticket-history"].$get({
                query: { limit: "100" },
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const obs = hubTicketHistoryPageResponseSchema.parse(
                await res.json(),
              );
              const hasSync = obs.items.some((o) => o.operation === "sync");
              const hasNoopStatus =
                obs.items.filter((o) => o.operation === "status").length >= 2;
              return hasSync && hasNoopStatus ? obs : undefined;
            },
            15_000,
            "all observations synced",
          );

          await waitFor(
            async () => {
              const res = await hubRead.api.v2.turns[":turnId"].$get({
                param: { turnId: codeOnlyRun.turn.turnId },
              });
              return res.status === 200 ? true : undefined;
            },
            15_000,
            "code-only turn synced",
          );

          // AC 6: Close session and stop source node daemon cleanly before independent Hub API v2 verification.
          await starClient.closeSession({ sessionId: writerSessionId });
          await starClient.stopDaemon();

          // Reverse lookup by originTurnId and originSessionId returns only actual written changes (07 and 08).
          const byTurnRes = await hubRead.api.v2["ticket-history"].$get({
            query: { originTurnId: writerTurnId, includeContent: "true" },
          });
          assertHubProtocolV2(byTurnRes);
          assert.equal(byTurnRes.status, 200);
          const byTurn = hubTicketHistoryPageResponseSchema.parse(
            await byTurnRes.json(),
          );
          const byTurnItems = byTurn.items.flatMap((obs) => obs.items);
          assert.equal(byTurnItems.length, 2);
          assert.deepStrictEqual(
            byTurnItems.map((item) => item.ticketId),
            ["07", "08"],
          );
          assert.match(byTurnItems[0]?.content ?? "", /Ticket 07 Initial/u);
          assert.equal(byTurnItems[0]?.statusBefore, "open");
          assert.equal(byTurnItems[0]?.statusAfter, "in_progress");
          assert.deepStrictEqual(byTurnItems[0]?.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });
          assert.match(
            byTurnItems[1]?.content ?? "",
            /Ticket 08 Written By Unauth Turn/u,
          );
          assert.deepStrictEqual(byTurnItems[1]?.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });

          const bySessionRes = await hubRead.api.v2["ticket-history"].$get({
            query: { originSessionId: writerSessionId },
          });
          assertHubProtocolV2(bySessionRes);
          assert.equal(bySessionRes.status, 200);
          const bySession = hubTicketHistoryPageResponseSchema.parse(
            await bySessionRes.json(),
          );
          assert.deepStrictEqual(
            bySession.items.flatMap((obs) =>
              obs.items.map((item) => item.ticketId),
            ),
            ["07", "08"],
          );

          // Code-only turn mentioning 04 has zero ticket changes.
          const codeOnlyChangesRes = await hubRead.api.v2[
            "ticket-history"
          ].$get({ query: { originTurnId: codeOnlyRun.turn.turnId } });
          assertHubProtocolV2(codeOnlyChangesRes);
          assert.equal(codeOnlyChangesRes.status, 200);
          const codeOnlyChanges = hubTicketHistoryPageResponseSchema.parse(
            await codeOnlyChangesRes.json(),
          );
          assert.equal(codeOnlyChanges.totalCount, 0);

          // Forward lookup on 07 shows origin only on the written status change (not initial create, not no-op status, not sync).
          const hist07Res = await hubRead.api.v2["ticket-history"].$get({
            query: { ticketGraphId: graph.ticketGraphId, ticketId: "07" },
          });
          assertHubProtocolV2(hist07Res);
          assert.equal(hist07Res.status, 200);
          const hist07 = hubTicketHistoryPageResponseSchema.parse(
            await hist07Res.json(),
          );
          const attributed07 = hist07.items.flatMap((obs) =>
            obs.items
              .filter((item) => item.ticketChangeOrigin !== undefined)
              .map((item) => ({ obs, item })),
          );
          assert.equal(attributed07.length, 1);
          assert.equal(attributed07[0]?.obs.operation, "status");
          assert.equal(attributed07[0]?.item.fileState, "written");
          assert.deepStrictEqual(attributed07[0]?.item.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });

          // Observation detail for sync, init, and no-op status must omit ticketChangeOrigin.
          const allObsRes = await hubRead.api.v2["ticket-history"].$get({
            query: { limit: "100" },
          });
          assertHubProtocolV2(allObsRes);
          assert.equal(allObsRes.status, 200);
          const allObs = hubTicketHistoryPageResponseSchema.parse(
            await allObsRes.json(),
          );
          for (const obs of allObs.items) {
            if (obs.operation === "sync" || obs.operation === "init") {
              assert.equal(
                obs.ticketChangeOrigin,
                undefined,
                `Non-write operation '${obs.operation}' must not carry ticketChangeOrigin`,
              );
            }
          }
          const noopObs = allObs.items.find(
            (obs) =>
              obs.operation === "status" &&
              obs.ticketChangeOrigin === undefined,
          );
          assert.ok(
            noopObs !== undefined,
            "Expected no-op status observation without ticketChangeOrigin",
          );
          const statusDetailRes = await hubRead.api.v2["ticket-observations"][
            ":factId"
          ].$get({
            param: { factId: attributed07[0].obs.factId },
          });
          assertHubProtocolV2(statusDetailRes);
          assert.equal(statusDetailRes.status, 200);
          const statusDetail = hubTicketObservationDetailResponseSchema.parse(
            await statusDetailRes.json(),
          );
          assert.deepStrictEqual(statusDetail.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });

          // Ticket 04 (mentioned in prompt, pasted, read, emitted in tool output) has zero origin links.
          const hist04Res = await hubRead.api.v2["ticket-history"].$get({
            query: { ticketGraphId: graph.ticketGraphId, ticketId: "04" },
          });
          assertHubProtocolV2(hist04Res);
          assert.equal(hist04Res.status, 200);
          const hist04 = hubTicketHistoryPageResponseSchema.parse(
            await hist04Res.json(),
          );
          assert.ok(
            hist04.items
              .flatMap((obs) => obs.items)
              .every((item) => item.ticketChangeOrigin === undefined),
          );

          // AC 5: Verify pasted prompt text and tool output ticket text arrived verbatim in Hub transcript without rewriting.
          const transcriptRes = await hubRead.api.v2.turns[
            ":turnId"
          ].transcript.$get({
            param: { turnId: writerTurnId },
            query: { limit: "100" },
          });
          assertHubProtocolV2(transcriptRes);
          assert.equal(transcriptRes.status, 200);
          const transcriptPage = transcriptPageResponseSchema.parse(
            await transcriptRes.json(),
          );
          let foundPastedPrompt = false;
          let foundToolOutput = false;
          for (const entry of transcriptPage.items) {
            const entryRes = await hubRead.api.v2["transcript-entries"][
              ":entryId"
            ].$get({
              param: { entryId: entry.entryId },
            });
            assertHubProtocolV2(entryRes);
            assert.equal(entryRes.status, 200);
            const record = transcriptRecordSchema.parse(await entryRes.json());
            if (record.contentText?.includes(pastedTicketText)) {
              foundPastedPrompt = true;
            }
            if (
              record.contentText?.includes(toolOutputTicketText) ||
              JSON.stringify(record.nativePayload ?? {}).includes(
                JSON.stringify(toolOutputTicketText),
              )
            ) {
              foundToolOutput = true;
            }
          }
          assert.equal(
            foundPastedPrompt,
            true,
            "Pasted prompt ticket text must be archived verbatim",
          );
          assert.equal(
            foundToolOutput,
            true,
            "Tool output ticket text must be archived verbatim",
          );
        } finally {
          await proxy.close();
          await hub.stop();
        }
      },
    );
  });

  void it("enforces single-end local_only rules: strips origin for local_only session writing under hub mode, keeps writes local during --no-hub or destination conflict, and never backfills later", async (t) => {
    await withIsolatedTestEnv(
      t,
      { extraEnv: { STAR_HUB_SYNC_INTERVAL_MS: "100" } },
      async (ctx) => {
        const cleanEnv = stripManagedAndHubEnv(ctx.env);
        const projectDir = path.join(ctx.rootDir, "tickets-project");
        const outDir = path.join(ctx.rootDir, "out");
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        const configPath = path.join(projectDir, "star-tickets.json");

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
          const issuesDir = path.join(projectDir, "issues");
          mkdirSync(issuesDir, { recursive: true });
          const tickets = createStarTicketsClient({
            cwd: projectDir,
            env: cleanEnv,
          });
          const graph = await tickets.initGraph({
            configPath,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          });
          writeFileSync(
            path.join(issuesDir, "09.md"),
            '---\nid: "09"\nstatus: "open"\nblocked_by: []\n---\n\n# Written by local_only session\n',
            "utf8",
          );
          writeFileSync(
            path.join(issuesDir, "10.md"),
            '---\nid: "10"\nstatus: "open"\nblocked_by: []\n---\n\n# Written under destination conflict\n',
            "utf8",
          );
          writeFileSync(
            path.join(issuesDir, "11.md"),
            '---\nid: "11"\nstatus: "open"\nblocked_by: []\n---\n\n# Written while node paused\n',
            "utf8",
          );

          const localWriteOut = path.join(outDir, "local-write.json");
          const conflictWriteOut = path.join(outDir, "conflict-write.json");
          const pausedHubWriteOut = path.join(outDir, "paused-hub-write.json");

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
                matchPromptIncludes: "LOCAL_SESSION_WRITE_09",
                resultText: "local-wrote-09",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "status",
                      "09",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    outputFile: localWriteOut,
                  },
                ],
              },
              {
                matchPromptIncludes: "HUB_SESSION_CONFLICT_WRITE_10",
                resultText: "hub-conflict-10",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "status",
                      "10",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    extraEnv: {
                      STAR_HUB_INGEST_URL: "http://127.0.0.1:19999",
                    },
                    outputFile: conflictWriteOut,
                  },
                ],
              },
              {
                matchPromptIncludes: "HUB_SESSION_PAUSED_WRITE_11",
                resultText: "hub-paused-11",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "status",
                      "11",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    outputFile: pausedHubWriteOut,
                  },
                ],
              },
            ],
          });

          // 1. Start in paused / local-only mode and create a local_only session.
          const localSession = await starClient.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
          });
          assert.equal(localSession.session.archiveMode, "local_only");

          // Enable Hub reporting on node.
          await starClient.configureNode({
            hubUrl: hub.baseUrl,
            ingestToken: INGEST_TOKEN,
          });

          // local_only session writes ticket 09 while node reporting is active:
          // ticket 09 uploads to Hub, but ticketChangeOrigin MUST be stripped.
          const localRun = await starClient.sendTurnAndWait({
            sessionId: localSession.session.sessionId,
            prompt: "LOCAL_SESSION_WRITE_09",
          });
          assert.equal(localRun.turn.status, "completed");
          assert.equal(readCapturedStatus(localWriteOut).status, 0);

          // 2. Create a hub session on an exclusive worker so its write origin remains unambiguous without shared-process identity extensions.
          const hubSession = await starClient.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
            allowNestedDispatch: true,
          });
          assert.equal(hubSession.session.archiveMode, "hub");

          // hub session writes ticket 10 with conflicting caller ingest URL -> stays local only.
          const conflictRun = await starClient.sendTurnAndWait({
            sessionId: hubSession.session.sessionId,
            prompt: "HUB_SESSION_CONFLICT_WRITE_10",
          });
          assert.equal(conflictRun.turn.status, "completed");
          assert.equal(readCapturedStatus(conflictWriteOut).status, 0);
          const conflictLocalHist = await tickets.listHistory({
            configPath,
            ticketId: "10",
          });
          assert.equal(conflictLocalHist.items[0]?.archiveMode, "local_only");
          assert.equal(
            conflictLocalHist.items[0]?.archiveConflictReason,
            "ARCHIVE_DESTINATION_CONFLICT",
          );

          // 3. Pause reporting (--no-hub): hub session writes ticket 11 -> stays local only.
          await starClient.configureNode({
            noHub: true,
          });
          const pausedRun = await starClient.sendTurnAndWait({
            sessionId: hubSession.session.sessionId,
            prompt: "HUB_SESSION_PAUSED_WRITE_11",
          });
          assert.equal(pausedRun.turn.status, "completed");
          assert.equal(readCapturedStatus(pausedHubWriteOut).status, 0);
          const pausedLocalHist = await tickets.listHistory({
            configPath,
            ticketId: "11",
          });
          assert.equal(pausedLocalHist.items[0]?.archiveMode, "local_only");
          assert.equal(
            pausedLocalHist.items[0]?.originSessionId,
            hubSession.session.sessionId,
          );

          // 4. Resume reporting to the same Hub URL: hub session's own turns upload,
          //    but tickets 10 & 11 and ticket 09's local origin are NEVER backfilled.
          await starClient.configureNode({
            hubUrl: hub.baseUrl,
            ingestToken: INGEST_TOKEN,
          });

          const hubRead = createHubReadClient(hub.baseUrl, READ_TOKEN);

          await waitFor(
            async () => {
              const res = await hubRead.api.v2["ticket-history"].$get({
                query: { ticketGraphId: graph.ticketGraphId, ticketId: "09" },
              });
              if (res.status !== 200) {
                return undefined;
              }
              const page = hubTicketHistoryPageResponseSchema.parse(
                await res.json(),
              );
              return page.totalCount >= 1 ? res : undefined;
            },
            15_000,
            "ticket 09 uploaded",
          );

          await waitFor(
            async () => {
              const res = await hubRead.api.v2.sessions[":sessionId"].$get({
                param: { sessionId: hubSession.session.sessionId },
              });
              return res.status === 200 ? res : undefined;
            },
            15_000,
            "hub session uploaded",
          );

          // Wait briefly for pausedRun turn to confirm too.
          await waitFor(
            async () => {
              const res = await hubRead.api.v2.turns[":turnId"].$get({
                param: { turnId: pausedRun.turn.turnId },
              });
              return res.status === 200 ? res : undefined;
            },
            15_000,
            "hub session paused turn uploaded",
          );

          // Ticket 09 is on Hub with NO ticketChangeOrigin, while local tickets.sqlite retains it.
          const hub09Res = await hubRead.api.v2["ticket-history"].$get({
            query: { ticketGraphId: graph.ticketGraphId, ticketId: "09" },
          });
          assertHubProtocolV2(hub09Res);
          assert.equal(hub09Res.status, 200);
          const hub09 = hubTicketHistoryPageResponseSchema.parse(
            await hub09Res.json(),
          );
          assert.equal(hub09.items.length, 1);
          assert.equal(hub09.items[0]?.items[0]?.ticketChangeOrigin, undefined);
          const local09 = await tickets.listHistory({
            configPath,
            ticketId: "09",
          });
          assert.equal(
            local09.items[0]?.originSessionId,
            localSession.session.sessionId,
          );

          // Tickets 10 and 11 are absent on Hub, and hub session has zero written ticket changes.
          const hub10Res = await hubRead.api.v2["ticket-history"].$get({
            query: { ticketGraphId: graph.ticketGraphId, ticketId: "10" },
          });
          assert.equal(hub10Res.status, 200);
          assert.equal(
            hubTicketHistoryPageResponseSchema.parse(await hub10Res.json())
              .totalCount,
            0,
          );
          const hub11Res = await hubRead.api.v2["ticket-history"].$get({
            query: { ticketGraphId: graph.ticketGraphId, ticketId: "11" },
          });
          assert.equal(hub11Res.status, 200);
          assert.equal(
            hubTicketHistoryPageResponseSchema.parse(await hub11Res.json())
              .totalCount,
            0,
          );
          const hubChangesRes = await hubRead.api.v2["ticket-history"].$get({
            query: { originSessionId: hubSession.session.sessionId },
          });
          assertHubProtocolV2(hubChangesRes);
          assert.equal(hubChangesRes.status, 200);
          const hubChanges = hubTicketHistoryPageResponseSchema.parse(
            await hubChangesRes.json(),
          );
          assert.equal(hubChanges.totalCount, 0);

          await starClient.closeSession({
            sessionId: localSession.session.sessionId,
          });
          await starClient.closeSession({
            sessionId: hubSession.session.sessionId,
          });
          await starClient.stopDaemon();
        } finally {
          await hub.stop();
        }
      },
    );
  });

  void it("archives ticket write origins from concurrent ordinary sessions without allowNestedDispatch and queries them by --turn", async (t) => {
    await withIsolatedTestEnv(
      t,
      { extraEnv: { STAR_HUB_SYNC_INTERVAL_MS: "100" } },
      async (ctx) => {
        const cleanEnv = stripManagedAndHubEnv(ctx.env);
        const projectDir = path.join(ctx.rootDir, "shared-tickets-project");
        const outDir = path.join(ctx.rootDir, "shared-out");
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        const configPath = path.join(projectDir, "star-tickets.json");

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
            hubUrl: hub.baseUrl,
            ingestToken: INGEST_TOKEN,
          });

          const issuesDir = path.join(projectDir, "issues");
          mkdirSync(issuesDir, { recursive: true });
          const tickets = createStarTicketsClient({
            cwd: projectDir,
            env: cleanEnv,
          });
          const graph = await tickets.initGraph({
            configPath,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          });
          writeFileSync(
            path.join(issuesDir, "31.md"),
            '---\nid: "31"\nstatus: "open"\nblocked_by: []\n---\n\n# Written from ambiguous shared worker\n',
            "utf8",
          );

          const startedA = path.join(outDir, "started-a");
          const startedB = path.join(outDir, "started-b");
          const release = path.join(outDir, "release");
          const write31Out = path.join(outDir, "write-31.json");
          const write32Out = path.join(outDir, "write-32.json");
          writeFileSync(
            path.join(issuesDir, "32.md"),
            '---\nid: "32"\nstatus: "open"\nblocked_by: []\n---\n\n# Written from second ordinary session\n',
            "utf8",
          );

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
                matchPrompt: "SHARED_TURN_A",
                turnStartedFile: startedA,
                waitForFileBeforeTurnComplete: release,
                resultText: "done-a",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "status",
                      "32",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    outputFile: write32Out,
                  },
                ],
              },
              {
                matchPrompt: "SHARED_TURN_B",
                turnStartedFile: startedB,
                waitForFileBeforeTurnComplete: release,
                resultText: "done-b",
                runCommands: [
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "status",
                      "31",
                      "--status",
                      "in_progress",
                      "--config",
                      configPath,
                    ],
                    outputFile: write31Out,
                  },
                ],
              },
            ],
          });

          const sesA = await starClient.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
          });
          const sesB = await starClient.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
          });

          const turnA = await starClient.sendTurn({
            sessionId: sesA.session.sessionId,
            prompt: "SHARED_TURN_A",
          });
          await waitForFile(startedA);
          const turnB = await starClient.sendTurn({
            sessionId: sesB.session.sessionId,
            prompt: "SHARED_TURN_B",
          });
          await waitForFile(startedB);
          await waitForFile(write31Out);
          await waitForFile(write32Out);
          writeFileSync(release, "go\n", "utf8");

          await starClient.waitForTurns({
            ids: [turnA.turn.turnId, turnB.turn.turnId],
            mode: "all",
            timeoutMs: 15_000,
          });
          assert.equal(readCapturedStatus(write31Out).status, 0);
          assert.equal(readCapturedStatus(write32Out).status, 0);

          const hubRead = createHubReadClient(hub.baseUrl, READ_TOKEN);
          const hub31 = await waitFor(
            async () => {
              const res = await hubRead.api.v2["ticket-history"].$get({
                query: { ticketGraphId: graph.ticketGraphId, ticketId: "31" },
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const page = hubTicketHistoryPageResponseSchema.parse(
                await res.json(),
              );
              return page.totalCount >= 1 ? page : undefined;
            },
            15_000,
            "ticket 31 archived",
          );
          assert.equal(hub31.items.length, 1);
          assert.deepStrictEqual(hub31.items[0]?.items[0]?.ticketChangeOrigin, {
            sessionId: sesB.session.sessionId,
            turnId: turnB.turn.turnId,
          });

          const hub32 = await waitFor(
            async () => {
              const res = await hubRead.api.v2["ticket-history"].$get({
                query: { ticketGraphId: graph.ticketGraphId, ticketId: "32" },
              });
              if (res.status !== 200) {
                return undefined;
              }
              assertHubProtocolV2(res);
              const page = hubTicketHistoryPageResponseSchema.parse(
                await res.json(),
              );
              return page.totalCount >= 1 ? page : undefined;
            },
            15_000,
            "ticket 32 archived",
          );
          assert.equal(hub32.items.length, 1);
          assert.deepStrictEqual(hub32.items[0]?.items[0]?.ticketChangeOrigin, {
            sessionId: sesA.session.sessionId,
            turnId: turnA.turn.turnId,
          });

          // Both ordinary turns are queryable by originTurnId and exportable via includeWriteTurns.
          const byTurnA = await hubRead.api.v2["ticket-history"].$get({
            query: { originTurnId: turnA.turn.turnId },
          });
          assert.equal(byTurnA.status, 200);
          assertHubProtocolV2(byTurnA);
          const byTurnAPage = hubTicketHistoryPageResponseSchema.parse(
            await byTurnA.json(),
          );
          assert.deepStrictEqual(
            byTurnAPage.items.flatMap((obs) =>
              obs.items.map((item) => item.ticketId),
            ),
            ["32"],
          );

          const byTurnB = await hubRead.api.v2["ticket-history"].$get({
            query: { originTurnId: turnB.turn.turnId },
          });
          assert.equal(byTurnB.status, 200);
          assertHubProtocolV2(byTurnB);
          const byTurnBPage = hubTicketHistoryPageResponseSchema.parse(
            await byTurnB.json(),
          );
          assert.deepStrictEqual(
            byTurnBPage.items.flatMap((obs) =>
              obs.items.map((item) => item.ticketId),
            ),
            ["31"],
          );

          const exportRes = await hubRead.api.v2.export.tickets.$get({
            query: {
              ticketGraphId: graph.ticketGraphId,
              includeWriteTurns: "true",
            },
          });
          assert.equal(
            exportRes.status,
            200,
            `export status=${String(exportRes.status)}`,
          );
          const exportBody = await exportRes.text();
          assert.match(exportBody, new RegExp(turnA.turn.turnId, "u"));
          assert.match(exportBody, new RegExp(turnB.turn.turnId, "u"));

          await starClient.closeSession({ sessionId: sesA.session.sessionId });
          await starClient.closeSession({ sessionId: sesB.session.sessionId });
          await starClient.stopDaemon();
        } finally {
          await hub.stop();
        }
      },
    );
  });
});
