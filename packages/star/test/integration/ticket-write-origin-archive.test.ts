import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  hubOriginTicketChangesPageResponseSchema,
  hubTicketHistoryPageResponseSchema,
  hubTicketObservationDetailResponseSchema,
  hubTicketObservationsPageResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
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
        const forkedDir = path.join(ctx.rootDir, "forked-project");
        const outDir = path.join(ctx.rootDir, "out");
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(forkedDir, { recursive: true });
        mkdirSync(outDir, { recursive: true });
        const configPath = path.join(projectDir, "star-tickets.json");
        const forkedConfigPath = path.join(forkedDir, "star-tickets.json");

        const hub = await startBuiltHubServer({
          dbPath: path.join(ctx.rootDir, "hub-v2.sqlite"),
          ingestToken: INGEST_TOKEN,
          readToken: READ_TOKEN,
        });
        const proxy = await createControllableHubProxy(hub.baseUrl);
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
            hubUrl: `${proxy.url}/`,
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
          const forkedGraph = await tickets.initGraph({
            configPath: forkedConfigPath,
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
            body: "# Ticket 04 Review Only\n\nMentioned in prompt and tool output only.\n",
          });
          await tickets.createTicket({
            configPath,
            id: "07",
            status: "open",
            body: "# Ticket 07 Initial\n\nInitial version.\n",
          });

          const pastedTicketText =
            '---\nid: "04"\nstatus: "open"\nblocked_by: []\n---\n\n# Pasted Ticket 04 Verbatim\n\nExact prompt text with https://example.invalid/pasted\n';
          const toolOutputTicketText =
            '---\nid: "04"\nstatus: "open"\nblocked_by: []\n---\n\n# Tool Output Ticket 04 Verbatim\n\nExact tool output with https://example.invalid/tool\n';

          const outs = {
            show04: path.join(outDir, "show-04.json"),
            list: path.join(outDir, "list.json"),
            check: path.join(outDir, "check.json"),
            history: path.join(outDir, "history.json"),
            status07: path.join(outDir, "status-07.json"),
            status07Noop: path.join(outDir, "status-07-noop.json"),
            create08: path.join(outDir, "create-08.json"),
            sync: path.join(outDir, "sync.json"),
            forkId: path.join(outDir, "fork-id.json"),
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
                      "create",
                      "--id",
                      "08",
                      "--status",
                      "open",
                      "--blocked-by",
                      "07",
                      "--body",
                      "# Ticket 08 Written By Unauth Turn\n",
                      "--config",
                      configPath,
                    ],
                    outputFile: outs.create08,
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
                  {
                    bin: process.execPath,
                    args: [
                      ...CLI_PREFIX,
                      "tickets",
                      "fork-id",
                      "--config",
                      forkedConfigPath,
                    ],
                    outputFile: outs.forkId,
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

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["ticket-changes", writerTurnId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              const parsed = hubOriginTicketChangesPageResponseSchema.parse(
                (JSON.parse(res.stdout) as { data: unknown }).data,
              );
              return parsed.totalCount >= 2 ? parsed : undefined;
            },
            15_000,
            "delayed ticket-changes sync",
          );

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["transcript", writerTurnId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              const page = transcriptPageResponseSchema.parse(
                (JSON.parse(res.stdout) as { data: unknown }).data,
              );
              return page.items.length >= 2 ? page : undefined;
            },
            15_000,
            "writer turn transcript sync",
          );

          // Wait for forked graph observation and codeOnlyRun turn to land as well.
          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["tickets", "observations", "--limit", "100"],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              const obs = hubTicketObservationsPageResponseSchema.parse(
                (JSON.parse(res.stdout) as { data: unknown }).data,
              );
              const hasFork = obs.items.some((o) => o.operation === "fork_id");
              const hasSync = obs.items.some((o) => o.operation === "sync");
              const hasNoopStatus =
                obs.items.filter((o) => o.operation === "status").length >= 2;
              return hasFork && hasSync && hasNoopStatus ? obs : undefined;
            },
            15_000,
            "all observations synced",
          );

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["ticket-changes", codeOnlyRun.turn.turnId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              return res.code === 0 ? true : undefined;
            },
            15_000,
            "code-only turn synced",
          );

          // AC 6: Close session and stop source node daemon cleanly before independent star-hub verification.
          await starClient.closeSession({ sessionId: writerSessionId });
          await starClient.stopDaemon();

          // Reverse lookup by turnId and sessionId returns only actual written changes (07 and 08).
          const byTurnOut = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["ticket-changes", writerTurnId, "--include-content"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(byTurnOut.code, 0, byTurnOut.stderr);
          const byTurn = hubOriginTicketChangesPageResponseSchema.parse(
            (JSON.parse(byTurnOut.stdout) as { data: unknown }).data,
          );
          assert.equal(byTurn.scope, "turn");
          assert.equal(byTurn.totalCount, 2);
          assert.deepStrictEqual(
            byTurn.items.map((item) => item.ticketId),
            ["07", "08"],
          );
          assert.match(byTurn.items[0]?.content ?? "", /Ticket 07 Initial/u);
          assert.equal(byTurn.items[0]?.statusBefore, "open");
          assert.equal(byTurn.items[0]?.statusAfter, "in_progress");
          assert.deepStrictEqual(byTurn.items[0]?.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });
          assert.match(
            byTurn.items[1]?.content ?? "",
            /Ticket 08 Written By Unauth Turn/u,
          );
          assert.deepStrictEqual(byTurn.items[1]?.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });

          const bySessionOut = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["ticket-changes", writerSessionId],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(bySessionOut.code, 0, bySessionOut.stderr);
          const bySession = hubOriginTicketChangesPageResponseSchema.parse(
            (JSON.parse(bySessionOut.stdout) as { data: unknown }).data,
          );
          assert.deepStrictEqual(
            bySession.items.map((item) => item.ticketId),
            ["07", "08"],
          );

          // Code-only turn mentioning 04 has zero ticket changes.
          const codeOnlyChangesOut = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["ticket-changes", codeOnlyRun.turn.turnId],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(codeOnlyChangesOut.code, 0, codeOnlyChangesOut.stderr);
          const codeOnlyChanges =
            hubOriginTicketChangesPageResponseSchema.parse(
              (JSON.parse(codeOnlyChangesOut.stdout) as { data: unknown }).data,
            );
          assert.equal(codeOnlyChanges.totalCount, 0);

          // Forward lookup on 07 shows origin only on the written status change (not initial create, not no-op status, not sync).
          const hist07Out = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["tickets", "history", graph.ticketGraphId, "07"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(hist07Out.code, 0, hist07Out.stderr);
          const hist07 = hubTicketHistoryPageResponseSchema.parse(
            (JSON.parse(hist07Out.stdout) as { data: unknown }).data,
          );
          const attributed07 = hist07.items.filter(
            (item) => item.ticketChangeOrigin !== undefined,
          );
          assert.equal(attributed07.length, 1);
          assert.equal(attributed07[0]?.operation, "status");
          assert.equal(attributed07[0]?.fileState, "written");
          assert.deepStrictEqual(attributed07[0]?.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });

          // Observation detail for sync, fork_id, init, and no-op status must omit ticketChangeOrigin.
          const allObsOut = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["tickets", "observations", "--limit", "100"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(allObsOut.code, 0, allObsOut.stderr);
          const allObs = hubTicketObservationsPageResponseSchema.parse(
            (JSON.parse(allObsOut.stdout) as { data: unknown }).data,
          );
          for (const obs of allObs.items) {
            if (
              obs.operation === "sync" ||
              obs.operation === "fork_id" ||
              obs.operation === "init"
            ) {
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
          const statusDetailOut = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: [
              "tickets",
              "observation",
              attributed07[0]!.observationFactId,
            ],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(statusDetailOut.code, 0, statusDetailOut.stderr);
          const statusDetail = hubTicketObservationDetailResponseSchema.parse(
            (JSON.parse(statusDetailOut.stdout) as { data: unknown }).data,
          );
          assert.deepStrictEqual(statusDetail.ticketChangeOrigin, {
            sessionId: writerSessionId,
            turnId: writerTurnId,
          });
          assert.equal(forkedGraph.ticketGraphId.startsWith("tg_"), true);

          // Ticket 04 (mentioned in prompt, pasted, read, emitted in tool output) has zero origin links.
          const hist04Out = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["tickets", "history", graph.ticketGraphId, "04"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(hist04Out.code, 0, hist04Out.stderr);
          const hist04 = hubTicketHistoryPageResponseSchema.parse(
            (JSON.parse(hist04Out.stdout) as { data: unknown }).data,
          );
          assert.ok(
            hist04.items.every((item) => item.ticketChangeOrigin === undefined),
          );

          // AC 5: Verify pasted prompt text and tool output ticket text arrived verbatim in Hub transcript without rewriting.
          const transcriptOut = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["transcript", writerTurnId, "--limit", "100"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(transcriptOut.code, 0, transcriptOut.stderr);
          const transcriptPage = transcriptPageResponseSchema.parse(
            (JSON.parse(transcriptOut.stdout) as { data: unknown }).data,
          );
          let foundPastedPrompt = false;
          let foundToolOutput = false;
          for (const entry of transcriptPage.items) {
            const entryOut = await runNodeCli({
              entry: STAR_HUB_CLI_PATH,
              args: ["entry", entry.entryId],
              cwd: ctx.rootDir,
              env: readEnv,
            });
            assert.equal(entryOut.code, 0, entryOut.stderr);
            const record = transcriptRecordSchema.parse(
              (JSON.parse(entryOut.stdout) as { data: unknown }).data,
            );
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

          // Text output explicitly distinguishes ticketChangeOrigin from dispatchOrigin.
          const textTurnChanges = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["ticket-changes", writerTurnId, "--output", "text"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(textTurnChanges.code, 0, textTurnChanges.stderr);
          assert.match(textTurnChanges.stdout, /ticketChangeOrigin=/u);
          assert.match(textTurnChanges.stdout, /distinct from dispatchOrigin/u);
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
          const tickets = createTicketsClient({
            cwd: projectDir,
            env: cleanEnv,
          });
          const graph = await tickets.initGraph({
            configPath,
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          });

          const localWriteOut = path.join(outDir, "local-write.json");
          const conflictWriteOut = path.join(outDir, "conflict-write.json");
          const pausedHubWriteOut = path.join(outDir, "paused-hub-write.json");

          ctx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            perSessionEnvIdentity: true,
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
                      "create",
                      "--id",
                      "09",
                      "--status",
                      "open",
                      "--body",
                      "# Written by local_only session\n",
                      "--config",
                      configPath,
                    ],
                    injectNativeSessionEnv: true,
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
                      "create",
                      "--id",
                      "10",
                      "--status",
                      "open",
                      "--body",
                      "# Written under destination conflict\n",
                      "--config",
                      configPath,
                    ],
                    injectNativeSessionEnv: true,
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
                      "create",
                      "--id",
                      "11",
                      "--status",
                      "open",
                      "--body",
                      "# Written while node paused\n",
                      "--config",
                      configPath,
                    ],
                    injectNativeSessionEnv: true,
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

          // 2. Create a hub session.
          const hubSession = await starClient.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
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

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["tickets", "history", graph.ticketGraphId, "09"],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              return res.code === 0 ? res : undefined;
            },
            15_000,
            "ticket 09 uploaded",
          );

          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["ticket-changes", hubSession.session.sessionId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              return res.code === 0 ? res : undefined;
            },
            15_000,
            "hub session uploaded",
          );

          // Wait briefly for pausedRun turn to confirm too.
          await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["turn", pausedRun.turn.turnId],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              return res.code === 0 ? res : undefined;
            },
            15_000,
            "hub session paused turn uploaded",
          );

          // Ticket 09 is on Hub with NO ticketChangeOrigin, while local tickets.sqlite retains it.
          const hub09Out = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["tickets", "history", graph.ticketGraphId, "09"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(hub09Out.code, 0, hub09Out.stderr);
          const hub09 = hubTicketHistoryPageResponseSchema.parse(
            (JSON.parse(hub09Out.stdout) as { data: unknown }).data,
          );
          assert.equal(hub09.items.length, 1);
          assert.equal(hub09.items[0]?.ticketChangeOrigin, undefined);
          const local09 = await tickets.listHistory({
            configPath,
            ticketId: "09",
          });
          assert.equal(
            local09.items[0]?.originSessionId,
            localSession.session.sessionId,
          );

          // Tickets 10 and 11 are absent on Hub, and hub session has zero ticket-changes.
          const hub10Out = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["tickets", "history", graph.ticketGraphId, "10"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(hub10Out.code, 1);
          const hub11Out = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["tickets", "history", graph.ticketGraphId, "11"],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(hub11Out.code, 1);
          const hubChangesOut = await runNodeCli({
            entry: STAR_HUB_CLI_PATH,
            args: ["ticket-changes", hubSession.session.sessionId],
            cwd: ctx.rootDir,
            env: readEnv,
          });
          assert.equal(hubChangesOut.code, 0, hubChangesOut.stderr);
          const hubChanges = hubOriginTicketChangesPageResponseSchema.parse(
            (JSON.parse(hubChangesOut.stdout) as { data: unknown }).data,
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

  void it("archives ticket written from a multi-session shared worker without native session ID with unknown origin omitted", async (t) => {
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
            hubUrl: hub.baseUrl,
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

          const startedA = path.join(outDir, "started-a");
          const startedB = path.join(outDir, "started-b");
          const release = path.join(outDir, "release");
          const write31Out = path.join(outDir, "write-31.json");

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
                      "create",
                      "--id",
                      "31",
                      "--status",
                      "open",
                      "--body",
                      "# Written from ambiguous shared worker\n",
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
          writeFileSync(release, "go\n", "utf8");

          await starClient.waitForTurns({
            ids: [turnA.turn.turnId, turnB.turn.turnId],
            mode: "all",
            timeoutMs: 15_000,
          });
          assert.equal(readCapturedStatus(write31Out).status, 0);

          const hub31 = await waitFor(
            async () => {
              const res = await runNodeCli({
                entry: STAR_HUB_CLI_PATH,
                args: ["tickets", "history", graph.ticketGraphId, "31"],
                cwd: ctx.rootDir,
                env: readEnv,
              });
              if (res.code !== 0) {
                return undefined;
              }
              return hubTicketHistoryPageResponseSchema.parse(
                (JSON.parse(res.stdout) as { data: unknown }).data,
              );
            },
            15_000,
            "ticket 31 archived",
          );
          assert.equal(hub31.items.length, 1);
          assert.equal(hub31.items[0]?.ticketChangeOrigin, undefined);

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
