import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import {
  archiveExportRecordSchema,
  buildSafeAttachmentExportPath,
  hubDiagnosticsSchema,
  hubModelsResponseSchema,
  hubNodesResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionsResponseSchema,
  hubTurnDetailResponseSchema,
  transcriptPageResponseSchema,
  type HubIngestBatchRequest,
} from "@star/protocol";
import { hc } from "hono/client";
import { z } from "zod";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  sha256Hex,
  startBuiltHubServer,
  startExternalTrapServer,
} from "../support/hub-test-harness.ts";

const identity = cliCommandIdentity(
  createRequire(import.meta.url)("../../package.json"),
);

function testRuntime(options: {
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? {},
    identity,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  return { runtime, stdout: () => stdout, stderr: () => stderr };
}

const structuredDataEnvelopeSchema = z.object({
  schemaVersion: z.literal("3"),
  outputMode: z.literal("structured"),
  kind: z.literal("data"),
  data: z.unknown(),
});

const structuredFailureEnvelopeSchema = z.object({
  schemaVersion: z.literal("3"),
  outputMode: z.literal("structured"),
  kind: z.literal("failure"),
  variant: z.string(),
  data: z.object({
    code: z.string(),
    message: z.string(),
    statusCode: z.number().optional(),
  }),
});

const schemaInputDocSchema = z.object({
  fields: z.array(
    z.object({
      key: z.string(),
      placeholder: z.string().optional(),
      default: z.unknown().optional(),
      description: z.string(),
    }),
  ),
  input: z.object({
    inputSchema: z.object({
      properties: z.record(
        z.string(),
        z.object({ default: z.unknown().optional() }),
      ),
    }),
  }),
});

const schemaSummaryDocSchema = z.object({
  kind: z.literal("summary"),
  schemaVersion: z.literal("7"),
  outputs: z.object({
    default: z.literal("structured"),
    modes: z.record(
      z.string(),
      z.object({
        format: z.enum(["structured", "text"]),
        delivery: z.enum(["atomic", "stream"]),
      }),
    ),
  }),
  examples: z.array(
    z
      .object({
        argv: z.array(z.string()),
        outputMode: z.enum(["structured", "text"]).optional(),
      })
      .strict(),
  ),
  next: z.array(
    z.object({
      target: z.string(),
      argv: z.array(z.string()),
    }),
  ),
});

function parseJsonUnknown(raw: string): unknown {
  return JSON.parse(raw);
}

function parseStructuredData<Schema extends z.ZodType>(
  stdout: string,
  schema: Schema,
): z.output<Schema> {
  const envelope = structuredDataEnvelopeSchema.parse(parseJsonUnknown(stdout));
  return schema.parse(envelope.data);
}

function parseStructuredFailure(stderr: string) {
  const envelope = structuredFailureEnvelopeSchema.parse(
    parseJsonUnknown(stderr),
  );
  return { variant: envelope.variant, data: envelope.data };
}

void describe("star-hub CLI help, schema contracts, and Hub API parity", () => {
  void it(
    "documents standalone read-only scope, override precedence, token separation, STAR_MANAGED, snapshot freshness, v7 schema discovery, and unified structured/text output modes with matching Hub behavior",
    { timeout: 120_000 },
    async (t) => {
      const rootHelp = testRuntime({ args: ["--help"] });
      assert.equal(await runCli(rootHelp.runtime), 0);
      const helpText = rootHelp.stdout();

      assert.match(helpText, /\nNotes\n/u);
      assert.match(helpText, /standalone read-only/iu);
      assert.match(helpText, /no local star daemon/iu);
      assert.match(helpText, /STAR_HUB_READ_URL/u);
      assert.match(helpText, /STAR_HUB_READ_TOKEN/u);
      assert.match(helpText, /never fall back/iu);
      assert.match(helpText, /STAR_HUB_INGEST_TOKEN/u);
      assert.match(helpText, /403/u);
      assert.match(helpText, /\[REDACTED\]/u);
      assert.match(helpText, /STAR_MANAGED/u);
      assert.match(helpText, /MANAGED_RECURSION_FORBIDDEN/u);
      assert.match(helpText, /last acknowledged/iu);
      assert.match(helpText, /local_only/u);
      assert.match(helpText, /local node configuration/u);
      assert.match(
        helpText,
        /pending archive uploads not yet acknowledged by this Hub/u,
      );
      assert.doesNotMatch(
        helpText,
        /\b(?:outbox|workerPool|config\.json|compressedBlobBytes)\b/iu,
      );
      assert.doesNotMatch(helpText, /--json/u);
      assert.doesNotMatch(helpText, /--output=json/u);

      // Traverse root --schema -> summary -> input/success/failures/wire:structured (all v7) without hardcoding total command count.
      const rootSchemaRun = testRuntime({ args: ["--schema"] });
      assert.equal(await runCli(rootSchemaRun.runtime), 0);
      const rootSchema = z
        .object({
          kind: z.literal("directory"),
          schemaVersion: z.literal("7"),
          children: z.array(
            z.object({
              command: z.string(),
              name: z.string(),
              kind: z.enum(["group", "command"]),
              path: z.array(z.string()),
              nextArgv: z.array(z.string()),
            }),
          ),
        })
        .parse(parseJsonUnknown(rootSchemaRun.stdout()));
      assert.ok(rootSchema.children.length >= 1);

      const queue: Array<{
        readonly command: string;
        readonly name: string;
        readonly kind: "group" | "command";
        readonly path: string[];
        readonly nextArgv: string[];
        readonly prefix: string[];
      }> = rootSchema.children.map((child) => ({ ...child, prefix: [] }));
      for (const child of queue) {
        const expectedPath = [...child.prefix, child.name];
        assert.deepStrictEqual(child.path, expectedPath);
        assert.deepStrictEqual(
          child.nextArgv.slice(0, expectedPath.length),
          expectedPath,
        );
        if (child.kind === "group") {
          const groupRun = testRuntime({ args: child.nextArgv });
          assert.equal(await runCli(groupRun.runtime), 0);
          const groupDir = z
            .object({
              kind: z.literal("directory"),
              schemaVersion: z.literal("7"),
              children: z.array(
                z.object({
                  command: z.string(),
                  name: z.string(),
                  kind: z.enum(["group", "command"]),
                  path: z.array(z.string()),
                  nextArgv: z.array(z.string()),
                }),
              ),
            })
            .parse(parseJsonUnknown(groupRun.stdout()));
          assert.ok(groupDir.children.length >= 1);
          queue.push(
            ...groupDir.children.map((nested) => ({
              ...nested,
              prefix: expectedPath,
            })),
          );
          continue;
        }
        assert.equal(child.kind, "command");
        const summaryRun = testRuntime({ args: child.nextArgv });
        assert.equal(await runCli(summaryRun.runtime), 0);
        const summaryDoc = schemaSummaryDocSchema.parse(
          parseJsonUnknown(summaryRun.stdout()),
        );
        assert.deepStrictEqual(
          Object.keys(summaryDoc.outputs.modes).toSorted(),
          ["structured", "text"],
        );
        for (const ex of summaryDoc.examples) {
          assert.deepStrictEqual(
            ex.argv.slice(0, expectedPath.length),
            expectedPath,
          );
          assert.notEqual(ex.argv[0], identity.commandName);
          assert.equal("shell" in ex, false);
        }
        assert.equal(
          summaryDoc.next.some((n) => n.target.endsWith(":json")),
          false,
        );
        for (const nextItem of summaryDoc.next) {
          const nextRun = testRuntime({ args: nextItem.argv });
          assert.equal(await runCli(nextRun.runtime), 0);
          const nextDoc = parseJsonUnknown(nextRun.stdout()) as {
            readonly schemaVersion?: unknown;
            readonly kind?: unknown;
            readonly wire?: {
              readonly data?: Record<
                string,
                {
                  readonly properties?: {
                    readonly schemaVersion?: { readonly const?: unknown };
                  };
                }
              >;
              readonly failure?: Record<
                string,
                {
                  readonly properties?: {
                    readonly schemaVersion?: { readonly const?: unknown };
                  };
                }
              >;
              readonly stream?: {
                readonly header?: {
                  readonly properties?: {
                    readonly schemaVersion?: { readonly const?: unknown };
                  };
                };
                readonly records?: Record<
                  string,
                  {
                    readonly properties?: {
                      readonly kind?: { readonly const?: unknown };
                    };
                  }
                >;
                readonly terminal?: {
                  readonly properties?: {
                    readonly kind?: { readonly const?: unknown };
                  };
                };
              };
            };
          };
          assert.equal(nextDoc.schemaVersion, "7");
          if (nextItem.target === "wire:structured") {
            assert.equal(nextDoc.kind, "wire");
            for (const dataSchema of Object.values(nextDoc.wire?.data ?? {})) {
              assert.equal(dataSchema.properties?.schemaVersion?.const, "3");
            }
            for (const failureSchema of Object.values(
              nextDoc.wire?.failure ?? {},
            )) {
              assert.equal(failureSchema.properties?.schemaVersion?.const, "3");
            }
            if (nextDoc.wire?.stream !== undefined) {
              assert.equal(
                nextDoc.wire.stream.header?.properties?.schemaVersion?.const,
                "3",
              );
              assert.equal(
                nextDoc.wire.stream.terminal?.properties?.kind?.const,
                "streamSuccess",
              );
              for (const rec of Object.values(
                nextDoc.wire.stream.records ?? {},
              )) {
                assert.equal(rec.properties?.kind?.const, "record");
              }
            }
          }
        }
      }

      assert.ok(
        rootSchema.children.some((c) => c.command === "logs"),
        "star-hub --schema directory must register logs command",
      );

      const logsHelpRun = testRuntime({ args: ["logs", "--help"] });
      assert.equal(await runCli(logsHelpRun.runtime), 0);
      assert.doesNotMatch(logsHelpRun.stdout(), /--follow\b/u);

      const logsRecordsRun = testRuntime({
        args: ["logs", "--schema=records:structured"],
      });
      assert.equal(await runCli(logsRecordsRun.runtime), 0);
      const logsRecordsDoc = parseJsonUnknown(logsRecordsRun.stdout()) as {
        readonly schemaVersion: string;
        readonly kind: string;
        readonly records: {
          readonly milestone?: {
            readonly outputSchema?: {
              readonly required?: readonly string[];
              readonly properties?: Record<string, unknown>;
            };
          };
        };
      };
      assert.equal(logsRecordsDoc.schemaVersion, "7");
      assert.equal(logsRecordsDoc.kind, "records");
      assert.ok(
        logsRecordsDoc.records.milestone?.outputSchema?.required?.includes(
          "milestoneId",
        ),
      );
      assert.ok(
        logsRecordsDoc.records.milestone?.outputSchema?.required?.includes(
          "sequence",
        ),
      );

      const logsWireRun = testRuntime({
        args: ["logs", "--schema=wire:structured"],
      });
      assert.equal(await runCli(logsWireRun.runtime), 0);
      const logsWireDoc = parseJsonUnknown(logsWireRun.stdout()) as {
        readonly schemaVersion: string;
        readonly kind: string;
        readonly wire: {
          readonly stream?: {
            readonly records?: { readonly milestone?: unknown };
            readonly terminal?: unknown;
          };
        };
      };
      assert.equal(logsWireDoc.schemaVersion, "7");
      assert.equal(logsWireDoc.kind, "wire");
      assert.ok(logsWireDoc.wire.stream?.records?.milestone !== undefined);
      assert.ok(logsWireDoc.wire.stream?.terminal !== undefined);

      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });
      let observedReadHits = 0;
      const echoingAuthServer = http.createServer((_req, res) => {
        observedReadHits += 1;
        res.writeHead(401, {
          "content-type": "application/json",
          "x-star-archive-protocol": "3",
        });
        res.end(
          JSON.stringify({
            code: "UNAUTHORIZED",
            message: "Rejected secret-read-override-token",
          }),
        );
      });
      t.after(async () => {
        echoingAuthServer.closeAllConnections();
        if (echoingAuthServer.listening) {
          await new Promise<void>((resolve) =>
            echoingAuthServer.close(() => resolve()),
          );
        }
      });
      await new Promise<void>((resolve) =>
        echoingAuthServer.listen(0, "127.0.0.1", resolve),
      );
      const echoAddr = echoingAuthServer.address();
      assert.ok(echoAddr !== null && typeof echoAddr !== "string");
      const echoUrl = `http://127.0.0.1:${String(echoAddr.port)}`;

      const validEnv = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      // Invalid explicit --hub-url never falls back to STAR_HUB_READ_URL.
      const invalidUrlRun = testRuntime({
        args: ["nodes", "--hub-url", "ftp://invalid-hub.example"],
        env: validEnv,
      });
      assert.equal(await runCli(invalidUrlRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(invalidUrlRun.stderr()).data.code,
        "INVALID_HUB_URL",
      );

      // Empty explicit --token never falls back to STAR_HUB_READ_TOKEN.
      const emptyTokenRun = testRuntime({
        args: ["nodes", "--token", ""],
        env: validEnv,
      });
      assert.equal(await runCli(emptyTokenRun.runtime), 2);
      assert.partialDeepStrictEqual(parseJsonUnknown(emptyTokenRun.stderr()), {
        schemaVersion: "3",
        kind: "usageFailure",
      });

      // Ingest token is rejected with HTTP 403 FORBIDDEN and redacted if echoed.
      const ingestTokenRun = testRuntime({
        args: ["nodes", "--token", hub.ingestToken],
        env: validEnv,
      });
      assert.equal(await runCli(ingestTokenRun.runtime), 1);
      const ingestFail = parseStructuredFailure(ingestTokenRun.stderr());
      assert.equal(ingestFail.data.code, "FORBIDDEN");
      assert.equal(ingestFail.data.statusCode, 403);
      assert.equal(ingestFail.data.message.includes(hub.ingestToken), false);

      // Server-echoed active bearer token is redacted from CLI diagnostics.
      const echoRun = testRuntime({
        args: [
          "nodes",
          "--hub-url",
          echoUrl,
          "--token",
          "secret-read-override-token",
        ],
        env: validEnv,
      });
      assert.equal(await runCli(echoRun.runtime), 1);
      const echoFail = parseStructuredFailure(echoRun.stderr());
      assert.equal(echoFail.data.code, "UNAUTHORIZED");
      assert.equal(
        echoFail.data.message.includes("secret-read-override-token"),
        false,
      );
      assert.match(echoFail.data.message, /\[REDACTED\]/u);

      // STAR_MANAGED rejects all commands including --help, --version, --schema, and --output text in structured v3 JSON before network I/O.
      const hitsBeforeManaged = observedReadHits;
      for (const managedArgs of [
        ["--help"],
        ["--version"],
        ["--schema"],
        ["nodes"],
        ["nodes", "--output", "text"],
      ]) {
        const managedRun = testRuntime({
          args: managedArgs,
          env: {
            STAR_MANAGED: "1",
            STAR_HUB_READ_URL: echoUrl,
            STAR_HUB_READ_TOKEN: hub.readToken,
          },
        });
        assert.equal(await runCli(managedRun.runtime), 1);
        assert.equal(managedRun.stdout(), "");
        const managedFail = parseStructuredFailure(managedRun.stderr());
        assert.equal(managedFail.variant, "managedForbidden");
        assert.equal(managedFail.data.code, "MANAGED_RECURSION_FORBIDDEN");
      }
      assert.equal(observedReadHits, hitsBeforeManaged);

      // Default output matches explicit --output structured and --output=structured.
      const defaultOut = testRuntime({
        args: ["nodes"],
        env: validEnv,
      });
      const explicitFlag = testRuntime({
        args: ["nodes", "--output", "structured"],
        env: validEnv,
      });
      const explicitEquals = testRuntime({
        args: ["nodes", "--output=structured"],
        env: validEnv,
      });
      assert.equal(await runCli(defaultOut.runtime), 0);
      assert.equal(await runCli(explicitFlag.runtime), 0);
      assert.equal(await runCli(explicitEquals.runtime), 0);
      assert.deepStrictEqual(
        parseStructuredData(defaultOut.stdout(), hubNodesResponseSchema),
        parseStructuredData(explicitFlag.stdout(), hubNodesResponseSchema),
      );
      assert.deepStrictEqual(
        parseStructuredData(defaultOut.stdout(), hubNodesResponseSchema),
        parseStructuredData(explicitEquals.stdout(), hubNodesResponseSchema),
      );
    },
  );

  void it(
    "distinguishes opaque list pagination (default 50, max 1000) from session/turn integer sequence transcript slicing across help, schema, and Hub responses",
    { timeout: 60_000 },
    async (t) => {
      for (const cmd of ["nodes", "models", "sessions"] as const) {
        const helpRun = testRuntime({ args: [cmd, "--help"] });
        assert.equal(await runCli(helpRun.runtime), 0);
        const help = helpRun.stdout();
        assert.match(help, /--cursor <nextCursor>/u);
        assert.match(help, /50/u);
        assert.match(help, /1000/u);
        assert.match(help, /nextCursor/u);

        const inputRun = testRuntime({ args: [cmd, "--schema=input"] });
        assert.equal(await runCli(inputRun.runtime), 0);
        const inputDoc = schemaInputDocSchema.parse(
          parseJsonUnknown(inputRun.stdout()),
        );
        const cursorField = inputDoc.fields.find((f) => f.key === "cursor");
        const limitField = inputDoc.fields.find((f) => f.key === "limit");
        assert.equal(cursorField?.placeholder, "nextCursor");
        assert.match(limitField?.description ?? "", /50/u);
        assert.match(limitField?.description ?? "", /1000/u);
      }

      const sessionsSummaryRun = testRuntime({
        args: ["sessions", "--schema"],
      });
      assert.equal(await runCli(sessionsSummaryRun.runtime), 0);
      const sessionsSummary = schemaSummaryDocSchema.parse(
        parseJsonUnknown(sessionsSummaryRun.stdout()),
      );
      assert.ok(sessionsSummary.examples.length >= 1);

      for (const cmd of ["session", "turn"] as const) {
        const helpRun = testRuntime({ args: [cmd, "--help"] });
        assert.equal(await runCli(helpRun.runtime), 0);
        const help = helpRun.stdout();
        assert.equal(help.includes("--cursor"), false);
        assert.equal(help.includes("--limit"), false);
        assert.equal(help.includes("nextTranscriptCursor"), false);
        assert.match(help, /star-hub logs/u);
        assert.match(help, /star-hub ledger/u);
        assert.match(help, /star-hub tools/u);
        assert.match(help, /star-hub transcript/u);

        const summaryRun = testRuntime({ args: [cmd, "--schema"] });
        assert.equal(await runCli(summaryRun.runtime), 0);
        const summary = schemaSummaryDocSchema.parse(
          parseJsonUnknown(summaryRun.stdout()),
        );
        assert.ok(summary.examples.length >= 1);
        for (const example of summary.examples) {
          assert.equal(example.argv.includes("--cursor"), false);
          assert.equal(example.argv.includes("--limit"), false);
        }

        const inputRun = testRuntime({ args: [cmd, "--schema=input"] });
        assert.equal(await runCli(inputRun.runtime), 0);
        const inputDoc = schemaInputDocSchema.parse(
          parseJsonUnknown(inputRun.stdout()),
        );
        assert.equal(
          inputDoc.fields.some((f) => f.key === "cursor" || f.key === "limit"),
          false,
        );
      }

      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const ingestHeaders = { authorization: `Bearer ${hub.ingestToken}` };
      const t0 = "2026-12-13T10:00:00.000Z";

      // Seed 52 nodes (each with 1 model and 1 session) to exceed server default limit=50.
      for (let i = 1; i <= 52; i += 1) {
        const suffix = String(i).padStart(2, "0");
        const nodeId = `node-page-${suffix}`;
        const sessionId = `ses_page_${suffix}`;
        const createdAt =
          `2026-12-13T10:${suffix.slice(0, 1)}${suffix.slice(1)}:00.000Z`.replace(
            /T10:(\d{2}):00/u,
            (_m, mins: string) => {
              const total = Number(mins);
              const h = 10 + Math.floor(total / 60);
              const m = String(total % 60).padStart(2, "0");
              return `T${String(h).padStart(2, "0")}:${m}:00`;
            },
          );
        const batch: HubIngestBatchRequest = buildTestBatch({
          nodeId,
          sentAt: t0,
          blobs: [],
          attachments: [],
          sessions: [
            {
              factHash: sha256Hex(`ses-${nodeId}`),
              session: {
                sessionId,
                nodeId,
                lifecycle: "open",
                summaryStatus: "idle",
                executionTarget: { harness: "codex", model: `model-${suffix}` },
                effortSelection: "harness_default",
                workspace: {
                  mode: "inherit",
                  requestedCwd: "/repo",
                  effectiveCwd: "/repo",
                  keepWorktree: false,
                  worktreeRetained: false,
                },
                archiveMode: "hub",
                archiveHubUrl: hub.baseUrl,
                nativeContextRecoverable: true,
                turnCount: 0,
                createdAt,
                updatedAt: createdAt,
              },
            },
          ],
          turns: [],
          transcriptEntries: [],
          toolCalls: [],
          milestones: [],
          usageLedger: [],
          quotaSnapshots: [],
          catalog: {
            nodeId,
            observedAt: t0,
            harnesses: [{ harness: "codex", status: "ready", observedAt: t0 }],
            models: [
              {
                harness: "codex",
                model: `model-${suffix}`,
                provider: "openai",
                supportedEfforts: ["medium"],
                enabled: true,
                observedAt: t0,
              },
            ],
          },
        });
        const ack = await client.api.v2.ingest.batch.$post(
          { json: batch },
          { headers: ingestHeaders },
        );
        assert.equal(ack.status, 200);
      }

      // Seed one session with 2 turns, toolCall, milestone, usageLedger, and 55 transcript entries (>50).
      const textBody = "Transcript entry content";
      const textHash = sha256Hex(textBody);
      const richEntries = Array.from({ length: 55 }, (_, idx) => {
        const seq = idx + 1;
        const turnId = seq <= 35 ? "trn_rich_1" : "trn_rich_2";
        return {
          factHash: sha256Hex(`rich-ent-${String(seq)}`),
          entry: {
            entryId: `ent_rich_${String(seq).padStart(2, "0")}`,
            sessionId: "ses_rich_slice",
            sequence: seq,
            turnId,
            observedAt: "2026-12-13T12:00:00.000Z",
            source: "harness" as const,
            harness: "codex" as const,
            kind: "assistant_message" as const,
            role: "final" as const,
            contentBlobHash: textHash,
            byteLength: Buffer.byteLength(textBody, "utf8"),
            completeness: "complete" as const,
          },
        };
      });
      const richAck = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-page-01",
            sentAt: "2026-12-13T12:00:01.000Z",
            blobs: [
              {
                blobHash: textHash,
                byteLength: Buffer.byteLength(textBody, "utf8"),
                encoding: "base64",
                contentBase64: Buffer.from(textBody, "utf8").toString("base64"),
              },
            ],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_rich_slice"),
                session: {
                  sessionId: "ses_rich_slice",
                  nodeId: "node-page-01",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: { harness: "codex", model: "model-01" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 2,
                  latestTurnId: "trn_rich_2",
                  latestTurnStatus: "completed",
                  createdAt: "2026-12-13T12:00:00.000Z",
                  updatedAt: "2026-12-13T12:00:01.000Z",
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_rich_1"),
                turn: {
                  turnId: "trn_rich_1",
                  sessionId: "ses_rich_slice",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "model-01" },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: "2026-12-13T12:00:00.000Z",
                  endedAt: "2026-12-13T12:00:00.500Z",
                },
              },
              {
                factHash: sha256Hex("trn_rich_2"),
                turn: {
                  turnId: "trn_rich_2",
                  sessionId: "ses_rich_slice",
                  turnSeq: 2,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "model-01" },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: "2026-12-13T12:00:00.600Z",
                  endedAt: "2026-12-13T12:00:01.000Z",
                },
              },
            ],
            transcriptEntries: richEntries,
            toolCalls: [
              {
                factHash: sha256Hex("tc_rich_1"),
                toolCall: {
                  toolCallId: "tc_rich_1",
                  sessionId: "ses_rich_slice",
                  turnId: "trn_rich_1",
                  toolName: "read_file",
                  status: "completed",
                  completeness: "complete",
                  startedAt: "2026-12-13T12:00:00.100Z",
                  endedAt: "2026-12-13T12:00:00.200Z",
                },
              },
            ],
            milestones: [
              {
                factHash: sha256Hex("ms_rich_1"),
                milestone: {
                  milestoneId: "ms_rich_1",
                  sessionId: "ses_rich_slice",
                  turnId: "trn_rich_1",
                  sequence: 1,
                  kind: "turn.status_changed",
                  observedAt: "2026-12-13T12:00:00.500Z",
                  summary: "Turn 1 done",
                },
              },
            ],
            usageLedger: [
              {
                factHash: sha256Hex("ul_rich_1"),
                entry: {
                  ledgerId: "ul_rich_1",
                  nodeId: "node-page-01",
                  sessionId: "ses_rich_slice",
                  turnId: "trn_rich_1",
                  harness: "codex",
                  model: "model-01",
                  observedAt: "2026-12-13T12:00:00.500Z",
                  tokens: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
                },
              },
            ],
            quotaSnapshots: [],
          }),
        },
        { headers: ingestHeaders },
      );
      assert.equal(richAck.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      // Server default limit=50 + opaque nextCursor across nodes, models, and sessions.
      const nodesP1 = testRuntime({ args: ["nodes"], env });
      assert.equal(await runCli(nodesP1.runtime), 0);
      const nodesP1Data = parseStructuredData(
        nodesP1.stdout(),
        hubNodesResponseSchema,
      );
      assert.equal(nodesP1Data.items.length, 50);
      assert.equal(nodesP1Data.totalCount, 52);
      assert.ok(nodesP1Data.nextCursor !== undefined);

      const nodesP2 = testRuntime({
        args: ["nodes", "--cursor", nodesP1Data.nextCursor],
        env,
      });
      assert.equal(await runCli(nodesP2.runtime), 0);
      const nodesP2Data = parseStructuredData(
        nodesP2.stdout(),
        hubNodesResponseSchema,
      );
      assert.equal(nodesP2Data.items.length, 2);
      assert.equal(nodesP2Data.nextCursor, undefined);

      const modelsP1 = testRuntime({ args: ["models"], env });
      assert.equal(await runCli(modelsP1.runtime), 0);
      const modelsP1Data = parseStructuredData(
        modelsP1.stdout(),
        hubModelsResponseSchema,
      );
      assert.equal(modelsP1Data.items.length, 50);
      assert.equal(modelsP1Data.totalCount, 52);
      assert.ok(modelsP1Data.nextCursor !== undefined);

      const sessionsP1 = testRuntime({ args: ["sessions"], env });
      assert.equal(await runCli(sessionsP1.runtime), 0);
      const sessionsP1Data = parseStructuredData(
        sessionsP1.stdout(),
        hubSessionsResponseSchema,
      );
      assert.equal(sessionsP1Data.items.length, 50);
      assert.equal(sessionsP1Data.totalCount, 53);
      assert.ok(sessionsP1Data.nextCursor !== undefined);

      // Integer sequence cursor is rejected on opaque-cursor list commands, and >1000 hits server limit error.
      const badListCursor = testRuntime({
        args: ["sessions", "--cursor", "0"],
        env,
      });
      assert.equal(await runCli(badListCursor.runtime), 1);
      assert.equal(
        parseStructuredFailure(badListCursor.stderr()).data.code,
        "BAD_REQUEST",
      );
      const overMaxLimit = testRuntime({
        args: ["sessions", "--limit", "1001"],
        env,
      });
      assert.equal(await runCli(overMaxLimit.runtime), 1);
      assert.equal(
        parseStructuredFailure(overMaxLimit.stderr()).data.code,
        "BAD_REQUEST",
      );

      // session returns slim overview + counts without embedded arrays or slice flags.
      const sessionAll = testRuntime({
        args: ["session", "ses_rich_slice"],
        env,
      });
      assert.equal(await runCli(sessionAll.runtime), 0);
      const sessionAllRaw = parseStructuredData(
        sessionAll.stdout(),
        z.record(z.string(), z.unknown()),
      );
      const sessionAllData =
        hubSessionDetailResponseSchema.parse(sessionAllRaw);
      assert.equal(sessionAllData.turnsCount, 2);
      assert.equal(sessionAllData.latestTurn?.turnId, "trn_rich_2");
      assert.equal(sessionAllData.toolCallsCount, 1);
      assert.equal(sessionAllData.transcriptEntriesCount, 55);
      assert.equal(sessionAllData.transcriptGapsCount, 0);
      assert.equal(sessionAllData.milestonesCount, 1);
      assert.equal(sessionAllData.usageLedgerCount, 1);
      for (const forbiddenKey of [
        "turns",
        "toolCalls",
        "transcriptEntries",
        "transcriptEntriesTotalCount",
        "nextTranscriptCursor",
        "milestones",
        "usageLedger",
      ]) {
        assert.equal(forbiddenKey in sessionAllRaw, false);
      }

      // turn returns single turn detail + static sessionContext + counts without embedded arrays.
      const turnAll = testRuntime({ args: ["turn", "trn_rich_1"], env });
      assert.equal(await runCli(turnAll.runtime), 0);
      const turnAllRaw = parseStructuredData(
        turnAll.stdout(),
        z.record(z.string(), z.unknown()),
      );
      const turnAllData = hubTurnDetailResponseSchema.parse(turnAllRaw);
      assert.equal(turnAllData.turn.turnId, "trn_rich_1");
      assert.equal(turnAllData.sessionContext.sessionId, "ses_rich_slice");
      assert.equal(turnAllData.toolCallsCount, 1);
      assert.equal(turnAllData.transcriptEntriesCount, 35);
      assert.equal(turnAllData.transcriptGapsCount, 0);
      assert.equal(turnAllData.milestonesCount, 1);
      assert.equal(turnAllData.usageLedgerCount, 1);
      assert.equal("session" in turnAllRaw, false);
      assert.equal(
        "summaryStatus" in
          (turnAllRaw.sessionContext as Record<string, unknown>),
        false,
      );

      // Legacy --cursor/--limit on session and turn are rejected as usageFailure (exit 2).
      for (const rejectedArgs of [
        ["session", "ses_rich_slice", "--limit", "30"],
        ["session", "ses_rich_slice", "--cursor", "0"],
        ["turn", "trn_rich_1", "--limit", "3"],
        ["turn", "trn_rich_1", "--cursor", "30"],
      ]) {
        const rejected = testRuntime({ args: rejectedArgs, env });
        assert.equal(await runCli(rejected.runtime), 2);
        assert.equal(rejected.stdout(), "");
      }

      // Paginated transcript drill-down replaces removed detail slicing.
      const txPage1 = testRuntime({
        args: ["transcript", "ses_rich_slice", "--limit", "30"],
        env,
      });
      assert.equal(await runCli(txPage1.runtime), 0);
      const txPage1Data = parseStructuredData(
        txPage1.stdout(),
        transcriptPageResponseSchema,
      );
      assert.equal(txPage1Data.items.length, 30);
      assert.ok(txPage1Data.nextCursor !== undefined);

      const txPage2 = testRuntime({
        args: [
          "transcript",
          "ses_rich_slice",
          "--cursor",
          txPage1Data.nextCursor,
          "--limit",
          "30",
        ],
        env,
      });
      assert.equal(await runCli(txPage2.runtime), 0);
      const txPage2Data = parseStructuredData(
        txPage2.stdout(),
        transcriptPageResponseSchema,
      );
      assert.equal(txPage2Data.items[0]?.sequence, 31);
      assert.equal(txPage2Data.items.length, 25);
      assert.equal(txPage2Data.nextCursor, undefined);

      const turnTxPage = testRuntime({
        args: ["transcript", "trn_rich_1", "--limit", "3"],
        env,
      });
      assert.equal(await runCli(turnTxPage.runtime), 0);
      const turnTxPageData = parseStructuredData(
        turnTxPage.stdout(),
        transcriptPageResponseSchema,
      );
      assert.deepStrictEqual(
        turnTxPageData.items.map((e) => e.sequence),
        [1, 2, 3],
      );
      assert.ok(turnTxPageData.nextCursor !== undefined);
    },
  );

  void it(
    "aligns sessions filter semantics, node/entry detail help, and diagnostics Hub-vs-node freshness with real Hub behavior",
    { timeout: 60_000 },
    async (t) => {
      const sessionsHelpRun = testRuntime({ args: ["sessions", "--help"] });
      assert.equal(await runCli(sessionsHelpRun.runtime), 0);
      const sessionsHelp = sessionsHelpRun.stdout();
      assert.match(sessionsHelp, /executionTarget\.harness/u);
      assert.match(sessionsHelp, /executionTarget\.model/u);
      assert.match(sessionsHelp, /observedTarget\.model/u);
      assert.match(sessionsHelp, /observedTarget\.provider/u);
      assert.match(
        sessionsHelp,
        /when reported, falling back to archived turns' observedTarget\.provider only when the session has no observedTarget\.provider/u,
      );
      assert.match(sessionsHelp, /local_only/u);
      assert.doesNotMatch(
        sessionsHelp,
        /\b(?:outbox|workerPool|config\.json|compressedBlobBytes)\b/iu,
      );

      const sessionsInputRun = testRuntime({
        args: ["sessions", "--schema=input"],
      });
      assert.equal(await runCli(sessionsInputRun.runtime), 0);
      const sessionsInput = schemaInputDocSchema.parse(
        parseJsonUnknown(sessionsInputRun.stdout()),
      );
      const providerField = sessionsInput.fields.find(
        (f) => f.key === "provider",
      );
      const modelField = sessionsInput.fields.find((f) => f.key === "model");
      const harnessField = sessionsInput.fields.find(
        (f) => f.key === "harness",
      );
      assert.match(
        harnessField?.description ?? "",
        /executionTarget\.harness/u,
      );
      assert.match(modelField?.description ?? "", /observedTarget\.model/u);
      assert.match(
        providerField?.description ?? "",
        /session observedTarget\.provider when reported; falls back to archived turns' observedTarget\.provider only when the session reports none/u,
      );

      const nodeHelpRun = testRuntime({ args: ["node", "--help"] });
      assert.equal(await runCli(nodeHelpRun.runtime), 0);
      assert.match(nodeHelpRun.stdout(), /NOT_FOUND/u);
      assert.match(nodeHelpRun.stdout(), /createdAt/u);

      const entryHelpRun = testRuntime({ args: ["entry", "--help"] });
      assert.equal(await runCli(entryHelpRun.runtime), 0);
      assert.match(entryHelpRun.stdout(), /contentText/u);
      assert.match(entryHelpRun.stdout(), /nativePayload/u);
      assert.match(entryHelpRun.stdout(), /replacesEquivalentEntryIds/u);
      assert.match(entryHelpRun.stdout(), /NOT_FOUND/u);

      const diagHelpRun = testRuntime({ args: ["diagnostics", "--help"] });
      assert.equal(await runCli(diagHelpRun.runtime), 0);
      const diagHelp = diagHelpRun.stdout();
      assert.match(diagHelp, /storage/u);
      assert.match(diagHelp, /--schema=success:structured/u);
      assert.match(diagHelp, /observedAt/u);
      assert.match(diagHelp, /diagnosticsObservedAt/u);
      assert.match(diagHelp, /last acknowledged/iu);
      assert.doesNotMatch(
        diagHelp,
        /\b(?:outbox|workerPool|config\.json|compressedBlobBytes|dbBytes|blobBytes|attachmentBytes)\b/iu,
      );

      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const ingestHeaders = { authorization: `Bearer ${hub.ingestToken}` };
      const oldSnapshotAt = "2026-12-13T09:00:00.000Z";
      const ack = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-filter",
            sentAt: oldSnapshotAt,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_prov_session"),
                session: {
                  sessionId: "ses_prov_session",
                  nodeId: "node-filter",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: { harness: "opencode", model: "req-m" },
                  effortSelection: "harness_default",
                  observedTarget: { provider: "prov-sess", model: "obs-m" },
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 0,
                  createdAt: "2026-12-13T09:01:00.000Z",
                  updatedAt: "2026-12-13T09:01:00.000Z",
                },
              },
              {
                factHash: sha256Hex("ses_prov_turn"),
                session: {
                  sessionId: "ses_prov_turn",
                  nodeId: "node-filter",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: { harness: "codex", model: "req-turn" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_prov_turn_1",
                  latestTurnStatus: "completed",
                  createdAt: "2026-12-13T09:02:00.000Z",
                  updatedAt: "2026-12-13T09:02:00.000Z",
                },
              },
              {
                factHash: sha256Hex("ses_no_prov"),
                session: {
                  sessionId: "ses_no_prov",
                  nodeId: "node-filter",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: { harness: "codex", model: "req-plain" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 0,
                  createdAt: "2026-12-13T09:03:00.000Z",
                  updatedAt: "2026-12-13T09:03:00.000Z",
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_prov_turn_1"),
                turn: {
                  turnId: "trn_prov_turn_1",
                  sessionId: "ses_prov_turn",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "req-turn" },
                  effortSelection: "harness_default",
                  observedTarget: { provider: "prov-turn", model: "obs-turn" },
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: "2026-12-13T09:02:00.000Z",
                  endedAt: "2026-12-13T09:02:10.000Z",
                },
                observedTarget: { provider: "prov-turn", model: "obs-turn" },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
            diagnostics: {
              nodeId: "node-filter",
              pid: 42,
              startedAt: oldSnapshotAt,
              observedAt: oldSnapshotAt,
              tracingEnabled: false,
              workerPool: {
                hits: 0,
                misses: 0,
                evictions: 0,
                managedProcesses: [],
              },
              phaseTimingsMs: {},
              storage: { dbBytes: 100, blobBytes: 0, capacityBlocked: false },
              outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 3 },
              harnesses: [
                {
                  harness: "codex",
                  status: "ready",
                  observedAt: oldSnapshotAt,
                },
              ],
              transcriptGapsCount: 0,
            },
          }),
        },
        { headers: ingestHeaders },
      );
      assert.equal(ack.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      const bySessProv = testRuntime({
        args: ["sessions", "--provider", "prov-sess"],
        env,
      });
      assert.equal(await runCli(bySessProv.runtime), 0);
      assert.deepStrictEqual(
        parseStructuredData(
          bySessProv.stdout(),
          hubSessionsResponseSchema,
        ).items.map((s) => s.sessionId),
        ["ses_prov_session"],
      );

      const byTurnProv = testRuntime({
        args: ["sessions", "--provider", "prov-turn"],
        env,
      });
      assert.equal(await runCli(byTurnProv.runtime), 0);
      assert.deepStrictEqual(
        parseStructuredData(
          byTurnProv.stdout(),
          hubSessionsResponseSchema,
        ).items.map((s) => s.sessionId),
        ["ses_prov_turn"],
      );

      const byObsModel = testRuntime({
        args: ["sessions", "--model", "obs-m"],
        env,
      });
      assert.equal(await runCli(byObsModel.runtime), 0);
      assert.deepStrictEqual(
        parseStructuredData(
          byObsModel.stdout(),
          hubSessionsResponseSchema,
        ).items.map((s) => s.sessionId),
        ["ses_prov_session"],
      );

      const byHarness = testRuntime({
        args: ["sessions", "--harness", "codex"],
        env,
      });
      assert.equal(await runCli(byHarness.runtime), 0);
      assert.deepStrictEqual(
        parseStructuredData(
          byHarness.stdout(),
          hubSessionsResponseSchema,
        ).items.map((s) => s.sessionId),
        ["ses_no_prov", "ses_prov_turn"],
      );

      const diagRun = testRuntime({ args: ["diagnostics"], env });
      assert.equal(await runCli(diagRun.runtime), 0);
      const diag = parseStructuredData(diagRun.stdout(), hubDiagnosticsSchema);
      assert.equal(diag.storage.sessionsCount, 3);
      assert.equal(diag.nodes[0]?.diagnosticsObservedAt, oldSnapshotAt);
      assert.ok(Date.parse(diag.observedAt) > Date.parse(oldSnapshotAt));
    },
  );

  void it(
    "matches session observedTarget.provider without falling back to turns when session provider is set, and falls back only when session provider is absent",
    { timeout: 60_000 },
    async (t) => {
      const sessionsHelpRun = testRuntime({ args: ["sessions", "--help"] });
      assert.equal(await runCli(sessionsHelpRun.runtime), 0);
      const sessionsHelp = sessionsHelpRun.stdout();
      assert.match(
        sessionsHelp,
        /session observedTarget\.provider when reported, falling back to archived turns' observedTarget\.provider only when the session has no observedTarget\.provider/u,
      );

      const sessionsInputRun = testRuntime({
        args: ["sessions", "--schema=input"],
      });
      assert.equal(await runCli(sessionsInputRun.runtime), 0);
      const sessionsInput = schemaInputDocSchema.parse(
        parseJsonUnknown(sessionsInputRun.stdout()),
      );
      const providerDesc =
        sessionsInput.fields.find((f) => f.key === "provider")?.description ??
        "";
      assert.match(
        providerDesc,
        /session observedTarget\.provider when reported; falls back to archived turns' observedTarget\.provider only when the session reports none/u,
      );
      assert.match(sessionsHelp, /--provider[\s\S]*only when the session/u);

      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const ingestHeaders = { authorization: `Bearer ${hub.ingestToken}` };
      const ack = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-provider-precedence",
            sentAt: "2026-12-14T10:00:00.000Z",
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_precedence_both"),
                session: {
                  sessionId: "ses_precedence_both",
                  nodeId: "node-provider-precedence",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: { harness: "codex", model: "req-m" },
                  effortSelection: "harness_default",
                  observedTarget: {
                    provider: "prov-session",
                    model: "obs-sess",
                  },
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_precedence_both_1",
                  latestTurnStatus: "completed",
                  createdAt: "2026-12-14T10:00:00.000Z",
                  updatedAt: "2026-12-14T10:00:10.000Z",
                },
              },
              {
                factHash: sha256Hex("ses_precedence_turn_only"),
                session: {
                  sessionId: "ses_precedence_turn_only",
                  nodeId: "node-provider-precedence",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: { harness: "codex", model: "req-m" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_precedence_fallback_1",
                  latestTurnStatus: "completed",
                  createdAt: "2026-12-14T10:01:00.000Z",
                  updatedAt: "2026-12-14T10:01:10.000Z",
                },
              },
              {
                factHash: sha256Hex("ses_precedence_none"),
                session: {
                  sessionId: "ses_precedence_none",
                  nodeId: "node-provider-precedence",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: { harness: "codex", model: "req-m" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 0,
                  createdAt: "2026-12-14T10:02:00.000Z",
                  updatedAt: "2026-12-14T10:02:00.000Z",
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_precedence_both_1"),
                turn: {
                  turnId: "trn_precedence_both_1",
                  sessionId: "ses_precedence_both",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "req-m" },
                  effortSelection: "harness_default",
                  observedTarget: {
                    provider: "prov-turn",
                    model: "obs-turn",
                  },
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: "2026-12-14T10:00:00.000Z",
                  endedAt: "2026-12-14T10:00:10.000Z",
                },
                observedTarget: { provider: "prov-turn", model: "obs-turn" },
              },
              {
                factHash: sha256Hex("trn_precedence_fallback_1"),
                turn: {
                  turnId: "trn_precedence_fallback_1",
                  sessionId: "ses_precedence_turn_only",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "req-m" },
                  effortSelection: "harness_default",
                  observedTarget: {
                    provider: "prov-turn",
                    model: "obs-turn",
                  },
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: "2026-12-14T10:01:00.000Z",
                  endedAt: "2026-12-14T10:01:10.000Z",
                },
                observedTarget: { provider: "prov-turn", model: "obs-turn" },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: ingestHeaders },
      );
      assert.equal(ack.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      const sessionLevelRun = testRuntime({
        args: ["sessions", "--provider", "prov-session"],
        env,
      });
      assert.equal(await runCli(sessionLevelRun.runtime), 0);
      assert.deepStrictEqual(
        parseStructuredData(
          sessionLevelRun.stdout(),
          hubSessionsResponseSchema,
        ).items.map((s) => s.sessionId),
        ["ses_precedence_both"],
      );

      const turnFallbackRun = testRuntime({
        args: ["sessions", "--provider", "prov-turn"],
        env,
      });
      assert.equal(await runCli(turnFallbackRun.runtime), 0);
      assert.deepStrictEqual(
        parseStructuredData(
          turnFallbackRun.stdout(),
          hubSessionsResponseSchema,
        ).items.map((s) => s.sessionId),
        ["ses_precedence_turn_only"],
      );
    },
  );

  void it(
    "aligns attachment and export contracts (observedAt window, directory replacement, 0-record success, external_reference, --strict scope) with Hub behavior",
    { timeout: 60_000 },
    async (t) => {
      const attHelpRun = testRuntime({ args: ["attachment", "--help"] });
      assert.equal(await runCli(attHelpRun.runtime), 0);
      const attHelp = attHelpRun.stdout();
      assert.match(attHelp, /inline_bytes/u);
      assert.match(attHelp, /atomically replaces/iu);
      assert.match(attHelp, /symbolic link/iu);
      assert.match(attHelp, /external_reference/u);
      assert.match(attHelp, /422/u);
      assert.match(attHelp, /UNPROCESSABLE_ENTITY/u);

      const attSummaryRun = testRuntime({ args: ["attachment", "--schema"] });
      assert.equal(await runCli(attSummaryRun.runtime), 0);
      const attSummary = schemaSummaryDocSchema.parse(
        parseJsonUnknown(attSummaryRun.stdout()),
      );
      assert.ok(attSummary.examples.length >= 1);

      const exportHelpRun = testRuntime({ args: ["export", "--help"] });
      assert.equal(await runCli(exportHelpRun.runtime), 0);
      const exportHelp = exportHelpRun.stdout();
      assert.match(exportHelp, /\[--strict\] \(default: false\)/u);
      assert.match(exportHelp, /observedAt/u);
      assert.match(exportHelp, /from <= to/u);
      assert.match(exportHelp, /transcript\.jsonl/u);
      assert.match(exportHelp, /attachments\//u);
      assert.match(exportHelp, /EXPORT_DESTINATION_EXISTS/u);
      assert.doesNotMatch(
        exportHelp,
        /replaces transcript\.jsonl|clearing any prior/iu,
      );
      assert.match(exportHelp, /recordsCount: 0/u);
      assert.match(exportHelp, /external_reference/u);
      assert.match(exportHelp, /local_only/u);
      assert.match(
        exportHelp,
        /pending archive uploads not yet acknowledged by this Hub/u,
      );
      assert.match(exportHelp, /truncation/u);
      assert.match(exportHelp, /tool call/iu);
      assert.doesNotMatch(
        exportHelp,
        /\b(?:outbox|workerPool|config\.json|compressedBlobBytes)\b/iu,
      );

      const exportInputRun = testRuntime({
        args: ["export", "--schema=input"],
      });
      assert.equal(await runCli(exportInputRun.runtime), 0);
      const exportInput = schemaInputDocSchema.parse(
        parseJsonUnknown(exportInputRun.stdout()),
      );
      const strictField = exportInput.fields.find((f) => f.key === "strict");
      assert.equal(strictField?.default, false);
      assert.match(strictField?.description ?? "", /EXPORT_INCOMPLETE/u);
      assert.match(strictField?.description ?? "", /truncation/u);
      assert.match(strictField?.description ?? "", /tool call/iu);
      assert.match(strictField?.description ?? "", /turn observation/iu);
      assert.match(strictField?.description ?? "", /delivery_failed/u);
      assert.equal(
        exportInput.input.inputSchema.properties.strict?.default,
        false,
      );
      assert.match(
        exportInput.fields.find((f) => f.key === "from")?.description ?? "",
        /observedAt/u,
      );
      assert.match(
        exportInput.fields.find((f) => f.key === "out")?.description ?? "",
        /archive\.jsonl/u,
      );
      assert.match(
        exportInput.fields.find((f) => f.key === "out")?.description ?? "",
        /transcript\.jsonl/u,
      );

      const exportSummaryRun = testRuntime({ args: ["export", "--schema"] });
      assert.equal(await runCli(exportSummaryRun.runtime), 0);
      const exportSummary = schemaSummaryDocSchema.parse(
        parseJsonUnknown(exportSummaryRun.stdout()),
      );
      assert.ok(exportSummary.examples.length >= 1);

      const ticketsExportHelpRun = testRuntime({
        args: ["tickets", "export", "--help"],
      });
      assert.equal(await runCli(ticketsExportHelpRun.runtime), 0);
      const ticketsExportHelp = ticketsExportHelpRun.stdout();
      assert.match(ticketsExportHelp, /\[--strict\] \(default: false\)/u);
      assert.match(ticketsExportHelp, /\[--include-write-turns\]/u);
      assert.match(ticketsExportHelp, /archive\.jsonl/u);
      assert.match(ticketsExportHelp, /transcript\.jsonl/u);
      assert.match(ticketsExportHelp, /attachments/u);
      assert.match(ticketsExportHelp, /EXPORT_DESTINATION_EXISTS/u);
      assert.match(ticketsExportHelp, /EXPORT_INCOMPLETE/u);
      assert.match(ticketsExportHelp, /ticketChangeOrigin/u);
      assert.match(ticketsExportHelp, /observedAt/u);
      assert.match(ticketsExportHelp, /recordsCount: 0/u);
      assert.doesNotMatch(
        ticketsExportHelp,
        /\b(?:outbox|workerPool|config\.json|compressedBlobBytes)\b/iu,
      );

      const ticketsExportInputRun = testRuntime({
        args: ["tickets", "export", "--schema=input"],
      });
      assert.equal(await runCli(ticketsExportInputRun.runtime), 0);
      const ticketsExportInput = schemaInputDocSchema.parse(
        parseJsonUnknown(ticketsExportInputRun.stdout()),
      );
      assert.equal(
        ticketsExportInput.fields.find((f) => f.key === "strict")?.default,
        false,
      );
      assert.equal(
        ticketsExportInput.fields.find((f) => f.key === "includeWriteTurns")
          ?.default,
        false,
      );
      assert.ok(
        ticketsExportInput.fields.find((f) => f.key === "graph") !== undefined,
      );
      assert.ok(
        ticketsExportInput.fields.find((f) => f.key === "node") !== undefined,
      );

      const ticketsExportSummaryRun = testRuntime({
        args: ["tickets", "export", "--schema"],
      });
      assert.equal(await runCli(ticketsExportSummaryRun.runtime), 0);
      const ticketsExportSummary = schemaSummaryDocSchema.parse(
        parseJsonUnknown(ticketsExportSummaryRun.stdout()),
      );
      assert.ok(ticketsExportSummary.examples.length >= 1);

      const workDir = mkdtempSync(
        path.join(tmpdir(), "star-hub-contract-exp-"),
      );
      const trap = await startExternalTrapServer();
      const hub = await startBuiltHubServer();
      t.after(async () => {
        try {
          await hub.stop();
        } finally {
          try {
            await trap.close();
          } finally {
            rmSync(workDir, { recursive: true, force: true });
          }
        }
      });

      const inlineBytes = Buffer.from("inline-attachment-payload", "utf8");
      const inlineSha = sha256Hex(inlineBytes);
      const msgBody = "Entry inside observedAt window";
      const msgHash = sha256Hex(msgBody);
      const relPath = buildSafeAttachmentExportPath("att_in_win", "win.bin");

      const client = hc<HubApi>(hub.baseUrl);
      const ack = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-exp",
            sentAt: "2026-12-13T12:00:00.000Z",
            blobs: [
              {
                blobHash: inlineSha,
                byteLength: inlineBytes.byteLength,
                encoding: "base64",
                contentBase64: inlineBytes.toString("base64"),
              },
              {
                blobHash: msgHash,
                byteLength: Buffer.byteLength(msgBody, "utf8"),
                encoding: "base64",
                contentBase64: Buffer.from(msgBody, "utf8").toString("base64"),
              },
            ],
            attachments: [
              {
                attachmentId: "att_in_win",
                delivery: "inline_bytes",
                mediaType: "application/octet-stream",
                originalName: "win.bin",
                byteLength: inlineBytes.byteLength,
                sha256: inlineSha,
                relativeExportPath: relPath,
                sessionId: "ses_exp_window",
                turnId: "trn_exp_clean",
                blobHash: inlineSha,
              },
              {
                attachmentId: "att_ext_win",
                delivery: "external_reference",
                mediaType: "text/plain",
                originalName: "remote.txt",
                externalUri: trap.url,
                sessionId: "ses_exp_window",
                turnId: "trn_exp_clean",
              },
            ],
            sessions: [
              {
                factHash: sha256Hex("ses_exp_window"),
                session: {
                  sessionId: "ses_exp_window",
                  nodeId: "node-exp",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: { harness: "codex", model: "gpt-5" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/repo",
                    effectiveCwd: "/repo",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 2,
                  latestTurnId: "trn_exp_clean",
                  latestTurnStatus: "completed",
                  // Both session.createdAt and turn.startedAt precede --from (10:00Z).
                  createdAt: "2026-12-13T08:00:00.000Z",
                  updatedAt: "2026-12-13T12:00:00.000Z",
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_exp_gapped"),
                turn: {
                  turnId: "trn_exp_gapped",
                  sessionId: "ses_exp_window",
                  turnSeq: 1,
                  status: "lost",
                  requestedTarget: { harness: "codex", model: "gpt-5" },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "unknown",
                  hasTranscriptGap: true,
                  startedAt: "2026-12-13T08:00:00.000Z",
                  endedAt: "2026-12-13T08:10:00.000Z",
                },
              },
              {
                factHash: sha256Hex("trn_exp_clean"),
                turn: {
                  turnId: "trn_exp_clean",
                  sessionId: "ses_exp_window",
                  turnSeq: 2,
                  status: "completed",
                  requestedTarget: { harness: "codex", model: "gpt-5" },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: "2026-12-13T09:00:00.000Z",
                  endedAt: "2026-12-13T12:00:00.000Z",
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_before_gap"),
                entry: {
                  entryId: "ent_before_gap",
                  sessionId: "ses_exp_window",
                  sequence: 1,
                  turnId: "trn_exp_gapped",
                  observedAt: "2026-12-13T08:05:00.000Z",
                  source: "star",
                  kind: "gap",
                  role: "gap",
                  byteLength: 0,
                  completeness: "missing_gap",
                },
              },
              {
                factHash: sha256Hex("ent_in_att"),
                entry: {
                  entryId: "ent_in_att",
                  sessionId: "ses_exp_window",
                  sequence: 2,
                  turnId: "trn_exp_clean",
                  observedAt: "2026-12-13T10:30:00.000Z",
                  source: "harness",
                  harness: "codex",
                  kind: "attachment",
                  role: "standalone",
                  byteLength: inlineBytes.byteLength,
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_in_win",
                    delivery: "inline_bytes",
                    mediaType: "application/octet-stream",
                    originalName: "win.bin",
                    byteLength: inlineBytes.byteLength,
                    sha256: inlineSha,
                    relativeExportPath: relPath,
                  },
                },
              },
              {
                factHash: sha256Hex("ent_ext_att"),
                entry: {
                  entryId: "ent_ext_att",
                  sessionId: "ses_exp_window",
                  sequence: 3,
                  turnId: "trn_exp_clean",
                  observedAt: "2026-12-13T10:35:00.000Z",
                  source: "harness",
                  harness: "codex",
                  kind: "attachment",
                  role: "standalone",
                  byteLength: 0,
                  completeness: "complete",
                  attachment: {
                    attachmentId: "att_ext_win",
                    delivery: "external_reference",
                    mediaType: "text/plain",
                    originalName: "remote.txt",
                    externalUri: trap.url,
                  },
                },
              },
              {
                factHash: sha256Hex("ent_after"),
                entry: {
                  entryId: "ent_after",
                  sessionId: "ses_exp_window",
                  sequence: 4,
                  turnId: "trn_exp_clean",
                  observedAt: "2026-12-13T12:00:00.000Z",
                  source: "harness",
                  harness: "codex",
                  kind: "assistant_message",
                  role: "final",
                  contentBlobHash: msgHash,
                  byteLength: Buffer.byteLength(msgBody, "utf8"),
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ack.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      // Attachment atomically replaces existing regular file, rejects symlink, and returns 422 on external_reference.
      const replacedAttPath = path.join(workDir, "replace-me.bin");
      writeFileSync(replacedAttPath, "old-bytes", "utf8");
      const attOk = testRuntime({
        args: ["attachment", "att_in_win", "--out", replacedAttPath],
        env,
      });
      assert.equal(await runCli(attOk.runtime), 0);
      assert.equal(
        Buffer.compare(readFileSync(replacedAttPath), inlineBytes),
        0,
      );

      const symTarget = path.join(workDir, "sym-target.bin");
      const symLinkPath = path.join(workDir, "sym-att.bin");
      symlinkSync(symTarget, symLinkPath);
      const attSym = testRuntime({
        args: ["attachment", "att_in_win", "--out", symLinkPath],
        env,
      });
      assert.equal(await runCli(attSym.runtime), 1);
      assert.equal(
        parseStructuredFailure(attSym.stderr()).data.code,
        "WRITE_FAILED",
      );
      assert.equal(existsSync(symTarget), false);

      const attExt = testRuntime({
        args: [
          "attachment",
          "att_ext_win",
          "--out",
          path.join(workDir, "ext.txt"),
        ],
        env,
      });
      assert.equal(await runCli(attExt.runtime), 1);
      const attExtFail = parseStructuredFailure(attExt.stderr());
      assert.equal(attExtFail.data.code, "UNPROCESSABLE_ENTITY");
      assert.equal(attExtFail.data.statusCode, 422);

      // Missing offset in --from is rejected as usageFailure (exit 2); from > to is BAD_REQUEST (exit 1).
      const noOffset = testRuntime({
        args: [
          "export",
          "--from",
          "2026-12-13T10:00:00",
          "--out",
          path.join(workDir, "no-offset"),
        ],
        env,
      });
      assert.equal(await runCli(noOffset.runtime), 2);

      const badRange = testRuntime({
        args: [
          "export",
          "--from",
          "2026-12-13T11:00:00Z",
          "--to",
          "2026-12-13T10:00:00Z",
          "--out",
          path.join(workDir, "bad-range"),
        ],
        env,
      });
      assert.equal(await runCli(badRange.runtime), 1);
      assert.equal(
        parseStructuredFailure(badRange.stderr()).data.code,
        "BAD_REQUEST",
      );

      // Export filtered by entry.observedAt includes entries from an earlier session/turn and passes --strict despite earlier gapped turn.
      const outDir = path.join(workDir, "export-out");
      mkdirSync(outDir, { recursive: true });
      writeFileSync(path.join(outDir, "keep-me.txt"), "sibling-file", "utf8");

      const strictWindowed = testRuntime({
        args: [
          "export",
          "--session",
          "ses_exp_window",
          "--from",
          "2026-12-13T18:30:00+08:00", // 10:30:00Z inclusive
          "--to",
          "2026-12-13T10:35:00Z", // 10:35:00Z inclusive
          "--strict",
          "--out",
          outDir,
        ],
        env,
      });
      assert.equal(await runCli(strictWindowed.runtime), 0);
      const exportSummaryOutputSchema = z.object({
        exportKind: z.literal("execution_window"),
        recordsCount: z.number().int().nonnegative(),
        recordCountsByType: z.record(
          z.string(),
          z.number().int().nonnegative(),
        ),
        inlineAttachmentsDownloaded: z.number().int().nonnegative(),
        externalReferencesCount: z.number().int().nonnegative(),
      });
      const winSummary = parseStructuredData(
        strictWindowed.stdout(),
        exportSummaryOutputSchema,
      );
      assert.equal(winSummary.recordCountsByType.transcript_entry, 2);
      assert.equal(winSummary.inlineAttachmentsDownloaded, 1);
      assert.equal(winSummary.externalReferencesCount, 1);
      assert.equal(existsSync(path.join(outDir, relPath)), true);
      const exportedRecords = readFileSync(
        path.join(outDir, "archive.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((line) => archiveExportRecordSchema.parse(parseJsonUnknown(line)))
        .filter((r) => r.recordType === "transcript_entry")
        .toSorted((a, b) => a.sequence - b.sequence);
      assert.deepStrictEqual(
        exportedRecords.map((r) => r.entryId),
        ["ent_in_att", "ent_ext_att"],
      );
      assert.equal(
        readFileSync(path.join(outDir, "keep-me.txt"), "utf8"),
        "sibling-file",
      );

      // Re-exporting into populated outDir refuses with EXPORT_DESTINATION_EXISTS and preserves archive.jsonl, attachments/, and keep-me.txt.
      const conflictReExport = testRuntime({
        args: [
          "export",
          "--session",
          "ses_exp_window",
          "--from",
          "2026-12-13T15:00:00Z",
          "--to",
          "2026-12-13T16:00:00Z",
          "--strict",
          "--out",
          outDir,
        ],
        env,
      });
      assert.equal(await runCli(conflictReExport.runtime), 1);
      assert.equal(
        parseStructuredFailure(conflictReExport.stderr()).data.code,
        "EXPORT_DESTINATION_EXISTS",
      );
      assert.equal(existsSync(path.join(outDir, relPath)), true);
      assert.equal(
        readFileSync(path.join(outDir, "keep-me.txt"), "utf8"),
        "sibling-file",
      );

      // Unfiltered --strict export catches the excluded gap entry in a fresh unrelated-only directory without creating export files.
      const unfilteredStrictDir = path.join(
        workDir,
        "export-unfiltered-strict",
      );
      mkdirSync(unfilteredStrictDir, { recursive: true });
      writeFileSync(
        path.join(unfilteredStrictDir, "keep-me.txt"),
        "strict-sibling",
        "utf8",
      );
      const strictUnfiltered = testRuntime({
        args: [
          "export",
          "--session",
          "ses_exp_window",
          "--strict",
          "--out",
          unfilteredStrictDir,
        ],
        env,
      });
      assert.equal(await runCli(strictUnfiltered.runtime), 1);
      assert.equal(
        parseStructuredFailure(strictUnfiltered.stderr()).data.code,
        "EXPORT_INCOMPLETE",
      );
      assert.equal(
        existsSync(path.join(unfilteredStrictDir, "archive.jsonl")),
        false,
      );
      assert.equal(
        readFileSync(path.join(unfilteredStrictDir, "keep-me.txt"), "utf8"),
        "strict-sibling",
      );

      // Zero-record export into non-conflicting directory succeeds (recordsCount: 0, passes --strict), writes empty archive.jsonl, and keeps unrelated sibling files.
      const emptyStrictDir = path.join(workDir, "export-empty-strict");
      mkdirSync(emptyStrictDir, { recursive: true });
      writeFileSync(
        path.join(emptyStrictDir, "keep-me.txt"),
        "empty-sibling",
        "utf8",
      );
      const emptyStrict = testRuntime({
        args: [
          "export",
          "--session",
          "ses_exp_window",
          "--from",
          "2026-12-13T15:00:00Z",
          "--to",
          "2026-12-13T16:00:00Z",
          "--strict",
          "--out",
          emptyStrictDir,
        ],
        env,
      });
      assert.equal(await runCli(emptyStrict.runtime), 0);
      const emptySummary = parseStructuredData(
        emptyStrict.stdout(),
        exportSummaryOutputSchema,
      );
      assert.equal(emptySummary.recordsCount, 0);
      assert.equal(emptySummary.inlineAttachmentsDownloaded, 0);
      assert.equal(
        readFileSync(path.join(emptyStrictDir, "archive.jsonl"), "utf8"),
        "",
      );
      assert.equal(existsSync(path.join(emptyStrictDir, "attachments")), false);
      assert.equal(
        readFileSync(path.join(emptyStrictDir, "keep-me.txt"), "utf8"),
        "empty-sibling",
      );

      // Subsequent 0-record export into emptyStrictDir (which now contains 0-byte archive.jsonl) rejects with EXPORT_DESTINATION_EXISTS.
      const emptyConflictAgain = testRuntime({
        args: [
          "export",
          "--session",
          "ses_exp_window",
          "--from",
          "2026-12-13T15:00:00Z",
          "--to",
          "2026-12-13T16:00:00Z",
          "--strict",
          "--out",
          emptyStrictDir,
        ],
        env,
      });
      assert.equal(await runCli(emptyConflictAgain.runtime), 1);
      assert.equal(
        parseStructuredFailure(emptyConflictAgain.stderr()).data.code,
        "EXPORT_DESTINATION_EXISTS",
      );
      assert.equal(
        readFileSync(path.join(emptyStrictDir, "archive.jsonl"), "utf8"),
        "",
      );
      assert.equal(
        readFileSync(path.join(emptyStrictDir, "keep-me.txt"), "utf8"),
        "empty-sibling",
      );
      assert.equal(trap.requestCount(), 0);
    },
  );

  void it("exposes unified tickets history in root --schema, removes ticket-changes and tickets observations, and rejects unknown options with exit 2", async () => {
    const rootSchema = testRuntime({ args: ["--schema"] });
    assert.equal(await runCli(rootSchema.runtime), 0, rootSchema.stderr());
    const rootDoc = JSON.parse(rootSchema.stdout()) as {
      readonly children: readonly {
        readonly command?: string;
        readonly name?: string;
        readonly children?: readonly {
          readonly command?: string;
          readonly name?: string;
        }[];
      }[];
    };
    assert.equal(
      rootDoc.children.some(
        (c) => c.command === "ticketChanges" || c.name === "ticket-changes",
      ),
      false,
    );
    const ticketsSchema = testRuntime({ args: ["tickets", "--schema"] });
    assert.equal(
      await runCli(ticketsSchema.runtime),
      0,
      ticketsSchema.stderr(),
    );
    const ticketsGroup = JSON.parse(ticketsSchema.stdout()) as {
      readonly children: readonly {
        readonly command?: string;
        readonly name?: string;
      }[];
    };
    assert.equal(
      ticketsGroup.children.some(
        (c) => c.command === "ticketsObservations" || c.name === "observations",
      ),
      false,
    );
    assert.ok(
      ticketsGroup.children.some(
        (c) => c.command === "ticketsHistory" && c.name === "history",
      ),
    );

    const summary = testRuntime({ args: ["tickets", "history", "--schema"] });
    assert.equal(await runCli(summary.runtime), 0, summary.stderr());
    const summaryDoc = schemaSummaryDocSchema.parse(
      JSON.parse(summary.stdout()),
    );
    assert.ok(summaryDoc.examples.length >= 1);

    const inputSchema = testRuntime({
      args: ["tickets", "history", "--schema=input"],
    });
    assert.equal(await runCli(inputSchema.runtime), 0, inputSchema.stderr());
    const inputDoc = schemaInputDocSchema.parse(
      JSON.parse(inputSchema.stdout()),
    );
    for (const key of [
      "graph",
      "ticket",
      "node",
      "replica",
      "operation",
      "from",
      "to",
      "session",
      "turn",
      "includeContent",
      "cursor",
      "limit",
    ]) {
      assert.ok(
        inputDoc.fields.some((f) => f.key === key),
        `Missing field '${key}' in tickets history input schema`,
      );
    }

    const help = testRuntime({ args: ["tickets", "history", "--help"] });
    assert.equal(await runCli(help.runtime), 0, help.stderr());
    assert.match(help.stdout(), /--session/u);
    assert.match(help.stdout(), /--turn/u);
    assert.match(help.stdout(), /--include-content/u);
    assert.match(help.stdout(), /tickets observation/u);

    const badFlag = testRuntime({
      args: ["tickets", "history", "--unknown-flag"],
    });
    assert.equal(await runCli(badFlag.runtime), 2);
    assert.equal(badFlag.stdout(), "");

    const removedTicketChanges = testRuntime({
      args: ["ticket-changes", "trn_1"],
    });
    assert.equal(await runCli(removedTicketChanges.runtime), 2);

    const removedObs = testRuntime({
      args: ["tickets", "observations"],
    });
    assert.equal(await runCli(removedObs.runtime), 2);
  });

  void it("exposes dispatched help, schema, and input validation contracts", async () => {
    const helpRes = testRuntime({ args: ["dispatched", "--help"] });
    assert.equal(await runCli(helpRes.runtime), 0);
    assert.match(helpRes.stdout(), /--cursor <nextCursor>/u);
    assert.match(helpRes.stdout(), /--limit <n>/u);
    assert.match(helpRes.stdout(), /childArchived/u);

    const schemaRes = testRuntime({ args: ["dispatched", "--schema"] });
    assert.equal(await runCli(schemaRes.runtime), 0);
    const summary = schemaSummaryDocSchema.parse(
      JSON.parse(schemaRes.stdout()),
    );
    assert.ok(summary.examples.length >= 1);

    const inputRes = testRuntime({ args: ["dispatched", "--schema=input"] });
    assert.equal(await runCli(inputRes.runtime), 0);
    const inputDoc = schemaInputDocSchema.parse(JSON.parse(inputRes.stdout()));
    assert.ok(inputDoc.fields.some((f) => f.key === "id"));
    assert.ok(inputDoc.fields.some((f) => f.key === "cursor"));
    assert.ok(inputDoc.fields.some((f) => f.key === "limit"));

    const badLimitRes = testRuntime({
      args: ["dispatched", "ses_1", "--limit", "0"],
    });
    assert.equal(await runCli(badLimitRes.runtime), 2);
    assert.equal(badLimitRes.stdout(), "");
  });

  void it("removes tickets export-graph and exposes unified tickets export scope validation contracts", async () => {
    const groupSchema = testRuntime({ args: ["tickets", "--schema"] });
    assert.equal(await runCli(groupSchema.runtime), 0, groupSchema.stderr());
    const groupDoc = JSON.parse(groupSchema.stdout()) as {
      readonly children: readonly {
        readonly command?: string;
        readonly name?: string;
      }[];
    };
    assert.equal(
      groupDoc.children.some(
        (c) => c.command === "exportGraph" || c.name === "export-graph",
      ),
      false,
    );
    assert.ok(
      groupDoc.children.some(
        (c) => c.command === "ticketsExport" && c.name === "export",
      ),
    );

    const removedRes = testRuntime({
      args: [
        "tickets",
        "export-graph",
        "tg_1234567890abcdef12345678",
        "--out",
        "./out",
      ],
    });
    assert.equal(await runCli(removedRes.runtime), 2);
    assert.equal(removedRes.stdout(), "");

    const badGraphRes = testRuntime({
      args: [
        "tickets",
        "export",
        "--graph",
        "not-a-graph",
        "--include-write-turns",
        "--out",
        "./out",
      ],
    });
    assert.equal(await runCli(badGraphRes.runtime), 2);
    assert.equal(badGraphRes.stdout(), "");

    const missingGraphRes = testRuntime({
      args: ["tickets", "export", "--include-write-turns", "--out", "./out"],
      env: {
        STAR_HUB_READ_URL: "http://127.0.0.1:9",
        STAR_HUB_READ_TOKEN: "tok_unused",
      },
    });
    assert.equal(await runCli(missingGraphRes.runtime), 2);
    assert.equal(
      (JSON.parse(missingGraphRes.stderr()) as { readonly kind: string }).kind,
      "usageFailure",
    );
  });
});
