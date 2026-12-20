import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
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
import { fileURLToPath } from "node:url";

import type { HubApi } from "@star/api/rpc";
import {
  buildSafeAttachmentExportPath,
  canonicalSha256,
  HUB_ARCHIVE_PROTOCOL_HEADER,
  HUB_ARCHIVE_PROTOCOL_VERSION,
  hubExportRecordSchema,
  hubSessionDetailResponseSchema,
  hubTurnDetailResponseSchema,
  ledgerPageResponseSchema,
  milestoneEventSchema,
  toolCallDetailResponseSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  type HubDiagnostics,
  type HubExportRecord,
  type HubModelsResponse,
  type HubNodeDetailResponse,
  type HubNodesResponse,
  type HubSessionDetailResponse,
  type HubSessionsResponse,
  type HubTurnDetailResponse,
  type MilestoneEvent,
  type TranscriptRecord,
  turnsPageResponseSchema,
} from "@star/protocol";
import { hc } from "hono/client";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  buildTestBatch,
  LARGE_SECRET_BODY,
  type TestBatchInput,
  MULTI_SLASH_MODEL,
  TEST_READ_TOKEN,
  seedPrimaryHubDataset,
  seedSecondaryHubDataset,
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
  readonly signal?: AbortSignal;
}) {
  let stdout = "";
  let stderr = "";
  const runtime: CliRuntime = {
    argv: ["node", identity.commandName, ...options.args],
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? {},
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    identity,
    write: ({ destination, chunk }) => {
      if (destination === "stdout") stdout += chunk;
      else stderr += chunk;
    },
  };
  return { runtime, stdout: () => stdout, stderr: () => stderr };
}

function parseStructuredData<T>(stdout: string): T {
  const envelope = JSON.parse(stdout) as {
    readonly schemaVersion: string;
    readonly kind: string;
    readonly data: T;
  };
  assert.equal(envelope.schemaVersion, "3");
  assert.equal(envelope.kind, "data");
  return envelope.data;
}

function parseStructuredFailure(stderr: string): {
  readonly variant: string;
  readonly data: {
    readonly code: string;
    readonly message: string;
    readonly statusCode?: number;
  };
} {
  const envelope = JSON.parse(stderr) as {
    readonly schemaVersion: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: {
      readonly code: string;
      readonly message: string;
      readonly statusCode?: number;
    };
  };
  assert.equal(envelope.schemaVersion, "3");
  assert.equal(envelope.kind, "failure");
  return { variant: envelope.variant, data: envelope.data };
}

function parseMilestoneJsonlOutput(stdout: string): {
  readonly headerCount: number;
  readonly milestones: readonly MilestoneEvent[];
  readonly streamSuccessCount: number;
  readonly lastKind: string | undefined;
} {
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  let headerCount = 0;
  let streamSuccessCount = 0;
  let lastKind: string | undefined;
  const milestones: MilestoneEvent[] = [];
  for (const line of lines) {
    const parsed = JSON.parse(line) as {
      readonly schemaVersion?: string;
      readonly kind: string;
      readonly variant?: string;
      readonly data?: unknown;
    };
    lastKind = parsed.kind;
    if (parsed.kind === "stream") {
      assert.equal(parsed.schemaVersion, "3");
      headerCount += 1;
      continue;
    }
    if (parsed.kind === "record") {
      assert.equal(parsed.variant, "milestone");
      milestones.push(milestoneEventSchema.parse(parsed.data));
      continue;
    }
    if (parsed.kind === "streamSuccess") {
      streamSuccessCount += 1;
      continue;
    }
    assert.fail(`Unexpected JSONL stream entry kind: ${parsed.kind}`);
  }
  return { headerCount, milestones, streamSuccessCount, lastKind };
}

function extractHarnessLines(textOut: string): string[] {
  return textOut.split("\n").filter((line) => line.startsWith("  Harness "));
}

async function assertAbortedCliRun(options: {
  readonly label: string;
  readonly args: readonly string[];
  readonly signal: AbortSignal;
  readonly absentPath?: string;
}): Promise<void> {
  const run = testRuntime({
    args: options.args,
    signal: options.signal,
  });
  const exitCode = await runCli(run.runtime);
  assert.equal(
    exitCode,
    1,
    `Expected exit code 1 (not 70) for ${options.label}; stderr=${run.stderr()}`,
  );
  assert.equal(run.stdout(), "");
  const fail = parseStructuredFailure(run.stderr());
  assert.equal(fail.variant, "requestFailed");
  assert.equal(fail.data.code, "ABORTED");
  assert.ok(fail.data.message.length > 0);
  if (options.absentPath !== undefined) {
    assert.equal(existsSync(options.absentPath), false);
  }
}

void describe("star-hub CLI contract, queries, auth, error handling, and streaming export", () => {
  void it(
    "exposes --help, --version, and native v7 --schema discovery without network access",
    { timeout: 30_000 },
    async () => {
      const version = testRuntime({ args: ["--version"] });
      assert.equal(await runCli(version.runtime), 0);
      assert.equal(
        version.stdout(),
        `${identity.commandName} ${identity.version}\n`,
      );

      const help = testRuntime({ args: ["--help"] });
      assert.equal(await runCli(help.runtime), 0);
      for (const cmd of [
        "nodes",
        "node",
        "models",
        "sessions",
        "session",
        "turn",
        "logs",
        "entry",
        "attachment",
        "diagnostics",
        "export",
      ]) {
        assert.ok(help.stdout().includes(cmd), `Missing ${cmd} in --help`);
      }
      assert.equal(help.stdout().includes("lookup"), false);

      const directory = testRuntime({ args: ["--schema"] });
      assert.equal(await runCli(directory.runtime), 0);
      const dirDoc = JSON.parse(directory.stdout()) as {
        readonly kind: string;
        readonly schemaVersion: string;
        readonly children: readonly { readonly command: string }[];
      };
      assert.equal(dirDoc.kind, "directory");
      assert.equal(dirDoc.schemaVersion, "7");
      assert.ok(dirDoc.children.some((c) => c.command === "export"));
      assert.equal(
        dirDoc.children.some((c) => c.command === "lookup"),
        false,
      );

      for (const cmd of ["nodes", "models", "sessions", "logs", "export"]) {
        const summary = testRuntime({ args: [cmd, "--schema"] });
        assert.equal(await runCli(summary.runtime), 0);
        const doc = JSON.parse(summary.stdout()) as {
          readonly kind: string;
          readonly schemaVersion: string;
          readonly command: string;
        };
        assert.equal(doc.kind, "summary");
        assert.equal(doc.schemaVersion, "7");
        assert.equal(doc.command, cmd);
      }

      for (const badArgs of [
        ["unknown-cmd"],
        ["models", "--limit", "0"],
        ["session", "ses_1", "--cursor", "0"],
        ["session", "ses_1", "--limit", "10"],
        ["turn", "trn_1", "--cursor", "0"],
        ["turn", "trn_1", "--limit", "10"],
        ["nodes", "--output", "structured", "--output", "text"],
        ["nodes", "--output", "text", "--unknown-flag"],
        ["nodes", "--json"],
        ["nodes", "--output=json"],
        ["nodes", "--schema=success:json"],
        ["logs", "ses_1", "--follow"],
        ["logs", "ses_1", "-f"],
        ["logs", "ses_1", "--tail", "0"],
        ["logs", "ses_1", "--tail", "-1"],
        ["logs", "ses_1", "--tail", "abc"],
        ["logs", "ses_1", "--tail", "1000001"],
        ["logs", "ses_1", "--after-seq", "-1"],
        ["logs", "ses_1", "--after-seq", "abc"],
        ["logs", "ses_1", "--after-seq", "9007199254740992"],
        ["logs", "."],
      ]) {
        const invalid = testRuntime({ args: badArgs });
        assert.equal(
          await runCli(invalid.runtime),
          2,
          `Expected usageFailure exit 2 for ${JSON.stringify(badArgs)}`,
        );
        assert.equal(invalid.stdout(), "");
        assert.partialDeepStrictEqual(JSON.parse(invalid.stderr()), {
          schemaVersion: "3",
          kind: "usageFailure",
        });
      }
    },
  );

  void it(
    "enforces Hub URL priority across two Hubs, rejects missing/invalid/unreachable/401/403, and verifies all four queries + on-demand reads + export",
    { timeout: 60_000 },
    async (t) => {
      const trap = await startExternalTrapServer();
      const hubA = await startBuiltHubServer();
      const hubB = await startBuiltHubServer({
        ingestToken: "hub-b-ingest-token",
        readToken: "hub-b-read-token",
      });
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-work-"));

      t.after(async () => {
        try {
          await hubA.stop();
        } finally {
          try {
            await hubB.stop();
          } finally {
            try {
              await trap.close();
            } finally {
              rmSync(workDir, { recursive: true, force: true });
            }
          }
        }
      });

      const seededA = await seedPrimaryHubDataset({
        baseUrl: hubA.baseUrl,
        ingestToken: hubA.ingestToken,
        externalTrapUrl: trap.url,
      });
      await seedSecondaryHubDataset({
        baseUrl: hubB.baseUrl,
        ingestToken: hubB.ingestToken,
      });

      // 1. Missing both --hub-url and STAR_HUB_READ_URL (even with legacy STAR_HUB_URL or ingest vars) -> clear error mentioning --hub-url and STAR_HUB_READ_URL.
      const missingUrl = testRuntime({ args: ["nodes"], env: {} });
      assert.equal(await runCli(missingUrl.runtime), 1);
      assert.equal(missingUrl.stdout(), "");
      const missingFail = parseStructuredFailure(missingUrl.stderr());
      assert.equal(missingFail.data.code, "MISSING_HUB_URL");
      assert.match(missingFail.data.message, /--hub-url/u);
      assert.match(missingFail.data.message, /STAR_HUB_READ_URL/u);
      assert.equal(missingFail.data.message.includes("STAR_HUB_URL"), false);

      const legacyAndIngestEnvIgnored = testRuntime({
        args: ["nodes"],
        env: {
          STAR_HUB_URL: hubA.baseUrl,
          STAR_HUB_INGEST_URL: hubA.baseUrl,
          STAR_HUB_INGEST_TOKEN: hubA.ingestToken,
        },
      });
      assert.equal(await runCli(legacyAndIngestEnvIgnored.runtime), 1);
      assert.equal(
        parseStructuredFailure(legacyAndIngestEnvIgnored.stderr()).data.code,
        "MISSING_HUB_URL",
      );

      // 2. --hub-url overrides STAR_HUB_READ_URL (Hub B vs Hub A), invalid --hub-url never falls back.
      const hubBViaOverride = testRuntime({
        args: ["nodes", "--hub-url", hubB.baseUrl, "--token", hubB.readToken],
        env: {
          STAR_HUB_READ_URL: hubA.baseUrl,
          STAR_HUB_READ_TOKEN: hubA.readToken,
        },
      });
      assert.equal(await runCli(hubBViaOverride.runtime), 0);
      const hubBNodes = parseStructuredData<HubNodesResponse>(
        hubBViaOverride.stdout(),
      );
      assert.deepStrictEqual(
        hubBNodes.items.map((n) => n.nodeId),
        ["node-hub-b"],
      );

      const badOverride = testRuntime({
        args: ["nodes", "--hub-url", "not-a-valid-url"],
        env: {
          STAR_HUB_READ_URL: hubA.baseUrl,
          STAR_HUB_READ_TOKEN: hubA.readToken,
        },
      });
      assert.equal(await runCli(badOverride.runtime), 1);
      assert.equal(
        parseStructuredFailure(badOverride.stderr()).data.code,
        "INVALID_HUB_URL",
      );

      // Closed ephemeral port must fail unreachable without falling back to Hub A.
      const closedPortServer = http.createServer();
      await new Promise<void>((resolve) =>
        closedPortServer.listen(0, "127.0.0.1", () => resolve()),
      );
      const closedAddr = closedPortServer.address();
      if (closedAddr === null || typeof closedAddr === "string") {
        throw new Error("Expected TCP port.");
      }
      const unreachableUrl = `http://127.0.0.1:${String(closedAddr.port)}`;
      await new Promise<void>((resolve) =>
        closedPortServer.close(() => resolve()),
      );

      const unreachableRes = testRuntime({
        args: ["nodes", "--hub-url", unreachableUrl],
        env: {
          STAR_HUB_READ_URL: hubA.baseUrl,
          STAR_HUB_READ_TOKEN: hubA.readToken,
        },
      });
      assert.equal(await runCli(unreachableRes.runtime), 1);
      assert.equal(
        parseStructuredFailure(unreachableRes.stderr()).data.code,
        "HUB_UNREACHABLE",
      );

      // 3. Auth: missing/wrong token -> 401; STAR_HUB_INGEST_TOKEN ignored -> 401; explicit/env ingest token -> 403; read token cannot ingest (403).
      const noTokenRes = testRuntime({
        args: ["nodes", "--hub-url", hubA.baseUrl],
        env: {},
      });
      assert.equal(await runCli(noTokenRes.runtime), 1);
      assert.equal(
        parseStructuredFailure(noTokenRes.stderr()).data.statusCode,
        401,
      );

      const ingestEnvNotUsedAsReadRes = testRuntime({
        args: ["nodes", "--hub-url", hubA.baseUrl],
        env: {
          STAR_HUB_INGEST_URL: hubA.baseUrl,
          STAR_HUB_INGEST_TOKEN: hubA.ingestToken,
        },
      });
      assert.equal(await runCli(ingestEnvNotUsedAsReadRes.runtime), 1);
      assert.equal(
        parseStructuredFailure(ingestEnvNotUsedAsReadRes.stderr()).data
          .statusCode,
        401,
      );

      const wrongTokenRes = testRuntime({
        args: ["nodes", "--hub-url", hubA.baseUrl, "--token", "wrong-secret"],
        env: { STAR_HUB_READ_TOKEN: hubA.readToken },
      });
      assert.equal(await runCli(wrongTokenRes.runtime), 1);
      assert.equal(
        parseStructuredFailure(wrongTokenRes.stderr()).data.statusCode,
        401,
      );

      const ingestTokenOnCli = testRuntime({
        args: ["nodes", "--hub-url", hubA.baseUrl, "--token", hubA.ingestToken],
      });
      assert.equal(await runCli(ingestTokenOnCli.runtime), 1);
      assert.equal(
        parseStructuredFailure(ingestTokenOnCli.stderr()).data.statusCode,
        403,
      );

      const hubAClient = hc<HubApi>(hubA.baseUrl);
      const readOnIngestRes = await hubAClient.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-alpha",
            sentAt: "2026-12-13T12:00:00.000Z",
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hubA.readToken}` } },
      );
      assert.equal(readOnIngestRes.status, 403);

      const envA = {
        STAR_HUB_READ_URL: hubA.baseUrl,
        STAR_HUB_READ_TOKEN: hubA.readToken,
      };

      // 4. Nodes & Quota parity (text + default structured JSON) & direct API cross-check.
      const nodesJsonRes = testRuntime({
        args: ["nodes"],
        env: envA,
      });
      assert.equal(await runCli(nodesJsonRes.runtime), 0);
      const nodesJson = parseStructuredData<HubNodesResponse>(
        nodesJsonRes.stdout(),
      );
      const nodesDirect = await hubAClient.api.v2.nodes.$get(undefined, {
        headers: { authorization: `Bearer ${hubA.readToken}` },
      });
      assert.equal(nodesDirect.status, 200);
      if (nodesDirect.status === 200) {
        assert.deepStrictEqual(nodesJson, await nodesDirect.json());
      }

      const nodesTextRes = testRuntime({
        args: ["nodes", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(nodesTextRes.runtime), 0);
      assert.match(nodesTextRes.stdout(), /node-alpha/u);
      assert.match(nodesTextRes.stdout(), /OAuth token expired/u);
      assert.match(
        nodesTextRes.stdout(),
        /star-one approaching rolling threshold/u,
      );
      assert.match(nodesTextRes.stdout(), /scope=account/u);
      assert.match(nodesTextRes.stdout(), /scope=provider.*provider=star-one/u);
      assert.match(
        nodesTextRes.stdout(),
        /does not imply dispatch permission/u,
      );
      assert.equal(nodesTextRes.stdout().includes("provider=star-two"), false);

      // 5. Models query: multi-slash lossless filter + dual-provider separation + no account quota copied.
      const modelsFilterRes = testRuntime({
        args: ["models", "--model", MULTI_SLASH_MODEL],
        env: envA,
      });
      assert.equal(await runCli(modelsFilterRes.runtime), 0);
      const filteredModels = parseStructuredData<HubModelsResponse>(
        modelsFilterRes.stdout(),
      );
      assert.equal(filteredModels.totalCount, 1);
      assert.equal(filteredModels.items[0]?.model, MULTI_SLASH_MODEL);
      assert.equal(filteredModels.items[0]?.provider, "star-one");
      assert.deepStrictEqual(filteredModels.items[0]?.supportedEfforts, [
        "low",
        "high",
      ]);

      const modelsTextRes = testRuntime({
        args: ["models", "--node", "node-alpha", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(modelsTextRes.runtime), 0);
      assert.match(modelsTextRes.stdout(), /provider=star-one/u);
      assert.match(modelsTextRes.stdout(), /provider=star-two/u);
      assert.equal(modelsTextRes.stdout().includes("primary_5h"), false);

      // 6. Sessions list & pagination: derived summary, multi-slash filter, NO large body in list.
      const sessionsPage1Res = testRuntime({
        args: ["sessions", "--limit", "2"],
        env: envA,
      });
      assert.equal(await runCli(sessionsPage1Res.runtime), 0);
      assert.equal(
        sessionsPage1Res.stdout().includes(LARGE_SECRET_BODY),
        false,
      );
      const sp1 = parseStructuredData<HubSessionsResponse>(
        sessionsPage1Res.stdout(),
      );
      assert.equal(sp1.totalCount, 4);
      assert.equal(sp1.items.length, 2);
      assert.ok(sp1.nextCursor !== undefined);

      const lostSessionFilterRes = testRuntime({
        args: [
          "sessions",
          "--status",
          "lost",
          "--provider",
          "star-one",
          "--model",
          MULTI_SLASH_MODEL,
          "--output",
          "text",
        ],
        env: envA,
      });
      assert.equal(await runCli(lostSessionFilterRes.runtime), 0);
      assert.match(lostSessionFilterRes.stdout(), /ses_alpha_multi/u);
      assert.match(
        lostSessionFilterRes.stdout(),
        /summary=lost latestTurn=lost turn=trn_alpha_2/u,
      );

      // Hub `sessions` text output distinguishes summaryStatus vs latestTurnStatus across created, idle, closed, and emits NextCursor.
      const hubAPage1Text = testRuntime({
        args: ["sessions", "--limit", "2", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(hubAPage1Text.runtime), 0);
      const hubAP1Lines = hubAPage1Text.stdout().trim().split(/\r?\n/u);
      const hubNextLine = hubAP1Lines.at(-1) ?? "";
      assert.match(hubNextLine, /^NextCursor: \S+$/u);
      const hubNextCursor = hubNextLine.slice("NextCursor: ".length);
      assert.match(
        hubAPage1Text.stdout(),
        /ses_beta_1 .*summary=idle latestTurn=completed turn=trn_beta_1/u,
      );
      assert.match(
        hubAPage1Text.stdout(),
        /ses_cross_page .*summary=closed latestTurn=completed turn=trn_cp_1/u,
      );

      const hubAPage2Text = testRuntime({
        args: [
          "sessions",
          "--limit",
          "2",
          "--cursor",
          hubNextCursor,
          "--output",
          "text",
        ],
        env: envA,
      });
      assert.equal(await runCli(hubAPage2Text.runtime), 0);
      assert.equal(hubAPage2Text.stdout().includes("NextCursor:"), false);
      assert.match(hubAPage2Text.stdout(), /ses_alpha_unknown/u);
      assert.match(hubAPage2Text.stdout(), /ses_alpha_multi/u);

      // Hub sessions rejects repo-scoped flags and turn-only `--status completed` with usageFailure (exit code 2),
      // while preserving `--node` + `--model` + `--harness` filtering without cross-node repo merging.
      for (const badHubArgs of [
        ["sessions", "--status", "completed"],
        ["sessions", "--cwd", "/workspace/demo"],
        ["sessions", "--all-repos"],
        ["sessions", "--include-closed"],
      ]) {
        const invalidHubRun = testRuntime({
          args: badHubArgs,
          env: envA,
        });
        assert.equal(
          await runCli(invalidHubRun.runtime),
          2,
          `Expected exit 2 for ${JSON.stringify(badHubArgs)}`,
        );
        assert.partialDeepStrictEqual(JSON.parse(invalidHubRun.stderr()), {
          schemaVersion: "3",
          kind: "usageFailure",
        });
      }

      const nodeAndModelFilter = testRuntime({
        args: [
          "sessions",
          "--node",
          "node-alpha",
          "--harness",
          "codex",
          "--model",
          "gpt-5-codex",
          "--status",
          "closed",
        ],
        env: envA,
      });
      assert.equal(await runCli(nodeAndModelFilter.runtime), 0);
      const filteredClosed = parseStructuredData<HubSessionsResponse>(
        nodeAndModelFilter.stdout(),
      );
      assert.equal(filteredClosed.totalCount, 1);
      assert.deepStrictEqual(
        filteredClosed.items.map((s) => s.sessionId),
        ["ses_cross_page"],
      );

      const hubBCreatedText = testRuntime({
        args: [
          "sessions",
          "--hub-url",
          hubB.baseUrl,
          "--token",
          hubB.readToken,
          "--status",
          "created",
          "--output",
          "text",
        ],
      });
      assert.equal(await runCli(hubBCreatedText.runtime), 0);
      assert.match(
        hubBCreatedText.stdout(),
        /ses_hub_b_1 .*summary=created latestTurn=none/u,
      );
      assert.equal(hubBCreatedText.stdout().includes("NextCursor:"), false);

      // 7. On-demand slim session, turn, transcript/tools/ledger drill-downs, entry, and attachment reads.
      const sessionDetailRes = testRuntime({
        args: ["session", "ses_alpha_multi", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(sessionDetailRes.runtime), 0);
      assert.match(sessionDetailRes.stdout(), /summary=lost/u);
      assert.match(sessionDetailRes.stdout(), /turns=2/u);
      assert.match(sessionDetailRes.stdout(), /transcriptGaps=1/u);
      assert.match(sessionDetailRes.stdout(), /milestones=4/u);
      assert.match(
        sessionDetailRes.stdout(),
        /star-hub transcript ses_alpha_multi/u,
      );
      assert.equal(
        sessionDetailRes.stdout().includes("thought (full-text)"),
        false,
      );

      const alphaTranscriptTextRes = testRuntime({
        args: ["transcript", "ses_alpha_multi", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(alphaTranscriptTextRes.runtime), 0);
      assert.match(alphaTranscriptTextRes.stdout(), /thought \(full-text\)/u);
      assert.match(
        alphaTranscriptTextRes.stdout(),
        /thought_summary \(summary-only\)/u,
      );
      assert.match(alphaTranscriptTextRes.stdout(), /omittedBytes=4096/u);

      const alphaToolsTextRes = testRuntime({
        args: ["tools", "ses_alpha_multi", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(alphaToolsTextRes.runtime), 0);
      assert.match(alphaToolsTextRes.stdout(), /parent=tc_alpha_parent/u);

      const unknownSessionRes = testRuntime({
        args: ["session", "ses_alpha_unknown", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(unknownSessionRes.runtime), 0);
      assert.match(unknownSessionRes.stdout(), /summary=unknown/u);
      assert.equal(
        unknownSessionRes.stdout().includes("thought (counts-only/no-text)"),
        false,
      );

      const unknownTranscriptTextRes = testRuntime({
        args: ["transcript", "ses_alpha_unknown", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(unknownTranscriptTextRes.runtime), 0);
      assert.match(
        unknownTranscriptTextRes.stdout(),
        /thought \(counts-only\/no-text\)/u,
      );
      assert.match(
        unknownTranscriptTextRes.stdout(),
        /nativeType=codex\.vendor_telemetry/u,
      );

      const unknownEntryJsonRes = testRuntime({
        args: ["entry", "ent_unknown_native_other"],
        env: envA,
      });
      assert.equal(await runCli(unknownEntryJsonRes.runtime), 0);
      const unknownEntry = parseStructuredData<TranscriptRecord>(
        unknownEntryJsonRes.stdout(),
      );
      assert.equal(unknownEntry.nativeType, "codex.vendor_telemetry");
      assert.deepStrictEqual(
        (unknownEntry as Record<string, unknown>).vendorExtensionTag,
        { tier: "custom", preserved: true },
      );

      // Node, session JSON, turn JSON, and positive inline attachment download commands.
      const nodeDetailRes = testRuntime({
        args: ["node", "node-alpha"],
        env: envA,
      });
      assert.equal(await runCli(nodeDetailRes.runtime), 0);
      const nodeDetail = parseStructuredData<HubNodeDetailResponse>(
        nodeDetailRes.stdout(),
      );
      assert.equal(nodeDetail.nodeId, "node-alpha");
      assert.equal(nodeDetail.sessionsCount, 3);

      const sessionJsonRes = testRuntime({
        args: ["session", "ses_alpha_multi"],
        env: envA,
      });
      assert.equal(await runCli(sessionJsonRes.runtime), 0);
      assert.equal(sessionJsonRes.stdout().includes(LARGE_SECRET_BODY), false);
      const sessionJson = hubSessionDetailResponseSchema.parse(
        parseStructuredData<HubSessionDetailResponse>(sessionJsonRes.stdout()),
      );
      assert.equal(sessionJson.session.summaryStatus, "lost");
      assert.equal(sessionJson.turnsCount, 2);
      assert.equal(sessionJson.latestTurn?.turnId, "trn_alpha_2");
      assert.equal(sessionJson.toolCallsCount, 2);
      assert.equal(sessionJson.transcriptEntriesCount, 6);
      assert.equal(sessionJson.transcriptGapsCount, 1);
      assert.equal(sessionJson.milestonesCount, 4);
      assert.equal(sessionJson.usageLedgerCount, 1);
      assert.equal(Object.hasOwn(sessionJson, "turns"), false);
      assert.equal(Object.hasOwn(sessionJson, "toolCalls"), false);
      assert.equal(Object.hasOwn(sessionJson, "transcriptEntries"), false);
      assert.equal(Object.hasOwn(sessionJson, "nextTranscriptCursor"), false);
      assert.equal(Object.hasOwn(sessionJson, "milestones"), false);
      assert.equal(Object.hasOwn(sessionJson, "usageLedger"), false);

      const turnJsonRes = testRuntime({
        args: ["turn", "trn_alpha_1"],
        env: envA,
      });
      assert.equal(await runCli(turnJsonRes.runtime), 0);
      const turnJson = hubTurnDetailResponseSchema.parse(
        parseStructuredData<HubTurnDetailResponse>(turnJsonRes.stdout()),
      );
      assert.equal(turnJson.turn.turnId, "trn_alpha_1");
      assert.equal(turnJson.sessionContext.sessionId, "ses_alpha_multi");
      assert.equal(turnJson.toolCallsCount, 2);
      assert.equal(turnJson.usageLedgerCount, 1);
      assert.equal(Object.hasOwn(turnJson, "session"), false);
      assert.equal(Object.hasOwn(turnJson, "toolCalls"), false);
      assert.equal(Object.hasOwn(turnJson, "transcriptEntries"), false);
      assert.equal(Object.hasOwn(turnJson, "milestones"), false);
      assert.equal(Object.hasOwn(turnJson, "usageLedger"), false);

      const turn1LedgerJsonRes = testRuntime({
        args: ["ledger", "trn_alpha_1"],
        env: envA,
      });
      assert.equal(await runCli(turn1LedgerJsonRes.runtime), 0);
      const turn1Ledger = ledgerPageResponseSchema.parse(
        parseStructuredData(turn1LedgerJsonRes.stdout()),
      );
      assert.equal(
        turn1Ledger.items[0]?.cost?.source,
        "harness_reported_actual",
      );

      const singleAttPath = path.join(workDir, "downloaded-single.bin");
      const singleAttCmd = testRuntime({
        args: ["attachment", "att_hub_bin", "--out", singleAttPath],
        env: envA,
      });
      assert.equal(await runCli(singleAttCmd.runtime), 0);
      assert.equal(
        Buffer.compare(
          readFileSync(singleAttPath),
          Buffer.from(seededA.attachmentBytes),
        ),
        0,
      );

      // 404 handling for missing node/session/turn/entry.
      for (const missingArgs of [
        ["node", "missing-node"],
        ["session", "ses_missing"],
        ["turn", "trn_missing"],
        ["entry", "ent_missing"],
      ]) {
        const missingCmd = testRuntime({ args: missingArgs, env: envA });
        assert.equal(await runCli(missingCmd.runtime), 1);
        assert.equal(
          parseStructuredFailure(missingCmd.stderr()).variant,
          "notFound",
        );
      }

      // External reference attachment must return 422 without calling trap server.
      const extAttCmd = testRuntime({
        args: [
          "attachment",
          "att_hub_ext",
          "--out",
          path.join(workDir, "should-not-exist.log"),
        ],
        env: envA,
      });
      assert.equal(await runCli(extAttCmd.runtime), 1);
      assert.equal(
        parseStructuredFailure(extAttCmd.stderr()).data.statusCode,
        422,
      );
      assert.equal(trap.requestCount(), 0);

      // 8. Diagnostics separates Hub storage from node diagnostics & offline last heartbeat.
      const diagJsonRes = testRuntime({ args: ["diagnostics"], env: envA });
      assert.equal(await runCli(diagJsonRes.runtime), 0);
      const diagData = parseStructuredData<HubDiagnostics>(
        diagJsonRes.stdout(),
      );
      assert.equal(diagData.storage.sessionsCount, 4);
      assert.equal(diagData.nodes.length, 2);

      const diagTextRes = testRuntime({
        args: ["diagnostics", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(diagTextRes.runtime), 0);
      assert.match(diagTextRes.stdout(), /HubStorage:/u);
      assert.match(
        diagTextRes.stdout(),
        /WorkerPool: hits=7 misses=2 evictions=1/u,
      );
      assert.match(diagTextRes.stdout(), /capacityBlocked=true/u);
      assert.match(diagTextRes.stdout(), /pendingCount=3 pendingBytes=1536/u);

      // 9. Cross-page export with attachments + external_reference (zero trap hits).
      const exportDir = path.join(workDir, "export-alpha");
      const exportRes = testRuntime({
        args: [
          "export",
          "--node",
          "node-alpha",
          "--out",
          exportDir,
          "--output",
          "text",
        ],
        env: envA,
      });
      assert.equal(await runCli(exportRes.runtime), 0);
      assert.match(
        exportRes.stdout(),
        new RegExp(`records=${String(seededA.totalPrimaryNodeEntries)}`, "u"),
      );
      assert.equal(trap.requestCount(), 0);

      const exportedLines = readFileSync(
        path.join(exportDir, "transcript.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as HubExportRecord);
      assert.equal(exportedLines.length, seededA.totalPrimaryNodeEntries);
      const exportedAttBytes = readFileSync(
        path.join(exportDir, seededA.attachmentRelPath),
      );
      assert.equal(
        Buffer.compare(exportedAttBytes, Buffer.from(seededA.attachmentBytes)),
        0,
      );
    },
  );

  void it(
    "fails non-zero and leaves no partial completed export when JSONL stream or attachment stream is interrupted",
    { timeout: 30_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-trunc-"));
      let mode: "mid_line" | "chunk_drop" | "att_drop" | "att_bad_hash" =
        "mid_line";

      const attPayload = Buffer.from("expected-full-attachment-payload-bytes");
      const attSha = createHash("sha256").update(attPayload).digest("hex");

      const validRecord1: HubExportRecord = {
        entryId: "ent_ok_1",
        sessionId: "ses_trunc",
        sequence: 1,
        turnId: "trn_trunc",
        observedAt: "2026-12-13T10:00:00.000Z",
        source: "star",
        kind: "user_prompt",
        role: "standalone",
        byteLength: 5,
        completeness: "complete",
        contentText: "hello",
        nodeId: "node-trunc",
        sessionLifecycle: "open",
        sessionSummaryStatus: "idle",
        executionTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        attachment: {
          attachmentId: "att_trunc_1",
          delivery: "inline_bytes",
          byteLength: attPayload.byteLength,
          sha256: attSha,
          relativeExportPath: "attachments/att_trunc_1-data.bin",
        },
      };

      const server = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (reqPath === "/api/v2/export/jsonl") {
          if (mode === "mid_line") {
            res.writeHead(200, {
              "content-type": "application/x-ndjson",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            });
            res.write(`${JSON.stringify(validRecord1)}\n`);
            res.end('{"entryId":"ent_partial"');
            return;
          }
          if (mode === "chunk_drop") {
            res.writeHead(200, {
              "content-type": "application/x-ndjson",
              "transfer-encoding": "chunked",
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            });
            res.write(`${JSON.stringify(validRecord1)}\n`, () => {
              res.socket?.destroy();
            });
            return;
          }
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(`${JSON.stringify(validRecord1)}\n`);
          return;
        }
        if (reqPath === "/api/v2/attachments/att_trunc_1") {
          if (mode === "att_drop") {
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": String(attPayload.byteLength),
              "x-content-sha256": attSha,
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            });
            res.write(attPayload.subarray(0, 10), () => {
              res.socket?.destroy();
            });
            return;
          }
          const tampered = Buffer.from(
            "tampered-wrong-attachment-payload-bytes",
          );
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(tampered.byteLength),
            "x-content-sha256": attSha,
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(tampered);
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("Expected TCP address");
      }
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          });
        } finally {
          rmSync(workDir, { recursive: true, force: true });
        }
      });

      for (const testCase of [
        "mid_line",
        "chunk_drop",
        "att_drop",
        "att_bad_hash",
      ] as const) {
        mode = testCase;
        const outDir = path.join(workDir, `out-${testCase}`);
        mkdirSync(outDir, { recursive: true });
        const run = testRuntime({
          args: [
            "export",
            "--out",
            outDir,
            "--hub-url",
            baseUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
        });
        const exitCode = await runCli(run.runtime);
        assert.equal(exitCode, 1, `Expected failure for mode=${testCase}`);
        assert.equal(run.stdout(), "");
        const fail = parseStructuredFailure(run.stderr());
        assert.equal(fail.data.code, "EXPORT_FAILED");
        assert.equal(
          existsSync(path.join(outDir, "transcript.jsonl")),
          false,
          `Partial transcript.jsonl must not exist for mode=${testCase}`,
        );
        assert.equal(
          existsSync(path.join(outDir, "attachments/att_trunc_1-data.bin")),
          false,
          `Partial attachment must not exist for mode=${testCase}`,
        );
        assert.deepStrictEqual(readdirSync(outDir), []);
        const residualEntries = readdirSync(workDir).filter(
          (name) =>
            name.includes(".tmp-") || name.includes(".star-hub-export-"),
        );
        assert.deepStrictEqual(residualEntries, []);
      }
    },
  );

  void it(
    "rejects non-attachments/* or nested or colliding relativeExportPath in client export and normalizes colliding paths end-to-end against real Hub",
    { timeout: 30_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-att-guard-"));
      const attBytes = Buffer.from("inline-guard-payload", "utf8");
      const attSha = createHash("sha256").update(attBytes).digest("hex");

      const makeRec = (
        entryId: string,
        attachmentId: string,
        relativeExportPath: string,
      ): HubExportRecord => ({
        entryId,
        sessionId: "ses_guard",
        sequence: entryId === "ent_g1" ? 1 : 2,
        turnId: "trn_guard",
        observedAt: "2026-12-13T10:00:00.000Z",
        source: "harness",
        kind: "attachment",
        role: "standalone",
        byteLength: attBytes.byteLength,
        completeness: "complete",
        nodeId: "node-guard",
        sessionLifecycle: "open",
        sessionSummaryStatus: "idle",
        executionTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        attachment: {
          attachmentId,
          delivery: "inline_bytes",
          byteLength: attBytes.byteLength,
          sha256: attSha,
          relativeExportPath,
        },
      });

      let badRecords: HubExportRecord[] = [];
      const server = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (reqPath === "/api/v2/export/jsonl") {
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(`${badRecords.map((r) => JSON.stringify(r)).join("\n")}\n`);
          return;
        }
        if (reqPath.startsWith("/api/v2/attachments/")) {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(attBytes.byteLength),
            "x-content-sha256": attSha,
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(attBytes);
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("Expected TCP address");
      }
      const mockBaseUrl = `http://127.0.0.1:${String(addr.port)}`;

      const hub = await startBuiltHubServer();
      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          });
        } finally {
          try {
            await hub.stop();
          } finally {
            rmSync(workDir, { recursive: true, force: true });
          }
        }
      });

      // 1. Client rejects transcript.jsonl, nested paths, and duplicate relative paths from a non-compliant server.
      const maliciousCases: {
        readonly name: string;
        readonly records: HubExportRecord[];
      }[] = [
        {
          name: "transcript-overwrite",
          records: [makeRec("ent_g1", "att_bad_1", "transcript.jsonl")],
        },
        {
          name: "nested-subdir",
          records: [makeRec("ent_g1", "att_bad_2", "attachments/foo/bar.bin")],
        },
        {
          name: "prefix-conflict",
          records: [
            makeRec("ent_g1", "att_pfx_1", "attachments/foo"),
            makeRec("ent_g2", "att_pfx_2", "attachments/foo/bar.bin"),
          ],
        },
        {
          name: "duplicate-relpath",
          records: [
            makeRec("ent_g1", "att_dup_1", "attachments/report.png"),
            makeRec("ent_g2", "att_dup_2", "attachments/report.png"),
          ],
        },
      ];

      for (const mc of maliciousCases) {
        badRecords = mc.records;
        const outDir = path.join(workDir, `bad-${mc.name}`);
        const run = testRuntime({
          args: [
            "export",
            "--out",
            outDir,
            "--hub-url",
            mockBaseUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
        });
        assert.equal(
          await runCli(run.runtime),
          1,
          `Expected export rejection for ${mc.name}`,
        );
        assert.equal(
          parseStructuredFailure(run.stderr()).data.code,
          "EXPORT_FAILED",
        );
        assert.equal(existsSync(outDir), false);
      }

      // 2. End-to-end against real Hub: transcript.jsonl & duplicate attachments/report.png normalize cleanly.
      const hubClient = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T10:00:00.000Z";
      const ws = {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };
      const tgt = { harness: "codex", model: "gpt-5-codex" };
      const ingestRes = await hubClient.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-e2e-att",
            sentAt: t0,
            blobs: [
              {
                blobHash: attSha,
                byteLength: attBytes.byteLength,
                encoding: "base64",
                contentBase64: attBytes.toString("base64"),
              },
            ],
            attachments: [
              {
                attachmentId: ".att_cross",
                sessionId: "ses_e2e_1",
                turnId: "trn_e2e_1",
                delivery: "inline_bytes",
                originalName: "report.png",
                byteLength: attBytes.byteLength,
                sha256: attSha,
                blobHash: attSha,
                relativeExportPath: "transcript.jsonl",
              },
              {
                attachmentId: "..att_cross",
                sessionId: "ses_e2e_2",
                turnId: "trn_e2e_2",
                delivery: "inline_bytes",
                originalName: "report.png",
                byteLength: attBytes.byteLength,
                sha256: attSha,
                blobHash: attSha,
                relativeExportPath: "attachments/report.png",
              },
            ],
            sessions: [
              {
                factHash: "h_ses_e2e_1",
                session: {
                  sessionId: "ses_e2e_1",
                  nodeId: "node-e2e-att",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: tgt,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_e2e_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
              {
                factHash: "h_ses_e2e_2",
                session: {
                  sessionId: "ses_e2e_2",
                  nodeId: "node-e2e-att",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: tgt,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_e2e_2",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: "h_trn_e2e_1",
                turn: {
                  turnId: "trn_e2e_1",
                  sessionId: "ses_e2e_1",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: tgt,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
              {
                factHash: "h_trn_e2e_2",
                turn: {
                  turnId: "trn_e2e_2",
                  sessionId: "ses_e2e_2",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: tgt,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: "h_ent_e2e_1",
                entry: {
                  entryId: "ent_e2e_1",
                  sessionId: "ses_e2e_1",
                  sequence: 1,
                  turnId: "trn_e2e_1",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "attachment",
                  role: "standalone",
                  contentBlobHash: attSha,
                  byteLength: attBytes.byteLength,
                  completeness: "complete",
                  attachment: {
                    attachmentId: ".att_cross",
                    delivery: "inline_bytes",
                    originalName: "report.png",
                    byteLength: attBytes.byteLength,
                    sha256: attSha,
                    relativeExportPath: "transcript.jsonl",
                  },
                },
              },
              {
                factHash: "h_ent_e2e_2",
                entry: {
                  entryId: "ent_e2e_2",
                  sessionId: "ses_e2e_2",
                  sequence: 1,
                  turnId: "trn_e2e_2",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "attachment",
                  role: "standalone",
                  contentBlobHash: attSha,
                  byteLength: attBytes.byteLength,
                  completeness: "complete",
                  attachment: {
                    attachmentId: "..att_cross",
                    delivery: "inline_bytes",
                    originalName: "report.png",
                    byteLength: attBytes.byteLength,
                    sha256: attSha,
                    relativeExportPath: "attachments/report.png",
                  },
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
      assert.equal(ingestRes.status, 200);

      const okOutDir = path.join(workDir, "ok-normalized");
      const okRun = testRuntime({
        args: [
          "export",
          "--out",
          okOutDir,
          "--hub-url",
          hub.baseUrl,
          "--token",
          hub.readToken,
        ],
      });
      assert.equal(await runCli(okRun.runtime), 0);
      const okData = parseStructuredData<{
        readonly inlineAttachmentsDownloaded: number;
        readonly attachmentPaths: readonly string[];
      }>(okRun.stdout());
      assert.equal(okData.inlineAttachmentsDownloaded, 2);
      assert.deepStrictEqual(okData.attachmentPaths, [
        buildSafeAttachmentExportPath(".att_cross", "report.png"),
        buildSafeAttachmentExportPath("..att_cross", "report.png"),
      ]);
      const jsonlLines = readFileSync(
        path.join(okOutDir, "transcript.jsonl"),
        "utf8",
      )
        .trim()
        .split("\n")
        .map((l) => {
          const parsed: unknown = JSON.parse(l);
          return hubExportRecordSchema.parse(parsed);
        });
      assert.equal(jsonlLines.length, 2);
      for (const line of jsonlLines) {
        const rel = line.attachment!.relativeExportPath!;
        assert.equal(
          Buffer.compare(readFileSync(path.join(okOutDir, rel)), attBytes),
          0,
        );
      }
    },
  );

  void it(
    "stages export atomically with zero residue on non-existent target, rejects symlink escapes, protects existing export items without overwriting, and supports 0-record empty exports",
    { timeout: 45_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-atomic-"));
      const attBytes = Buffer.from("atomic-stage-attachment-payload", "utf8");
      const attSha = createHash("sha256").update(attBytes).digest("hex");
      const validRel = buildSafeAttachmentExportPath(
        "att_stage_1",
        "stage.bin",
      );

      const validRecord: HubExportRecord = {
        entryId: "ent_stage_1",
        sessionId: "ses_stage",
        sequence: 1,
        turnId: "trn_stage",
        observedAt: "2026-12-13T10:00:00.000Z",
        source: "harness",
        kind: "attachment",
        role: "standalone",
        byteLength: attBytes.byteLength,
        completeness: "complete",
        nodeId: "node-stage",
        sessionLifecycle: "open",
        sessionSummaryStatus: "idle",
        executionTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        attachment: {
          attachmentId: "att_stage_1",
          delivery: "inline_bytes",
          byteLength: attBytes.byteLength,
          sha256: attSha,
          relativeExportPath: validRel,
        },
      };

      let mockMode: "ok" | "drop_att" | "empty" = "drop_att";
      let mockExportHits = 0;
      const mockServer = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (reqPath === "/api/v2/export/jsonl") {
          mockExportHits += 1;
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(
            mockMode === "empty" ? "" : `${JSON.stringify(validRecord)}\n`,
          );
          return;
        }
        if (reqPath === "/api/v2/attachments/att_stage_1") {
          if (mockMode === "drop_att") {
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": String(attBytes.byteLength),
              "x-content-sha256": attSha,
              [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
            });
            res.write(attBytes.subarray(0, 5), () => {
              res.socket?.destroy();
            });
            return;
          }
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(attBytes.byteLength),
            "x-content-sha256": attSha,
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(attBytes);
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>((resolve, reject) => {
        mockServer.once("error", reject);
        mockServer.listen(0, "127.0.0.1", () => resolve());
      });
      const mockAddr = mockServer.address();
      if (mockAddr === null || typeof mockAddr === "string") {
        throw new Error("Expected TCP address");
      }
      const mockBaseUrl = `http://127.0.0.1:${String(mockAddr.port)}`;

      const hub = await startBuiltHubServer();
      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            mockServer.close(() => resolve());
            mockServer.closeAllConnections();
          });
        } finally {
          try {
            await hub.stop();
          } finally {
            rmSync(workDir, { recursive: true, force: true });
          }
        }
      });

      // 1. Non-existent destination + mid-stream failure -> outDir must NOT exist and parent has zero .tmp-* / staging leftovers.
      const freshParent = path.join(workDir, "fresh-parent");
      mkdirSync(freshParent, { recursive: true });
      const nonExistentOut = path.join(freshParent, "nested-miss", "bundle");
      mockMode = "drop_att";
      const failFreshRun = testRuntime({
        args: [
          "export",
          "--out",
          nonExistentOut,
          "--hub-url",
          mockBaseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(failFreshRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(failFreshRun.stderr()).data.code,
        "EXPORT_FAILED",
      );
      assert.equal(existsSync(nonExistentOut), false);
      assert.equal(existsSync(path.join(freshParent, "nested-miss")), false);
      assert.deepStrictEqual(readdirSync(freshParent), []);

      // 2. Symlink escape guards: symlink attachments dir triggers EXPORT_DESTINATION_EXISTS; symlink outDir and symlink parent dir trigger EXPORT_FAILED.
      const outsideDir = path.join(workDir, "outside-target");
      mkdirSync(outsideDir, { recursive: true });

      const outWithSymAtt = path.join(workDir, "out-sym-att");
      mkdirSync(outWithSymAtt, { recursive: true });
      symlinkSync(outsideDir, path.join(outWithSymAtt, "attachments"));

      const outSymDest = path.join(workDir, "out-sym-dest");
      symlinkSync(outsideDir, outSymDest);

      const symParent = path.join(workDir, "sym-parent");
      symlinkSync(outsideDir, symParent);
      const outUnderSymParent = path.join(symParent, "child-bundle");

      mockMode = "ok";
      for (const testCase of [
        {
          dir: outWithSymAtt,
          expectedCode: "EXPORT_DESTINATION_EXISTS",
        },
        {
          dir: outSymDest,
          expectedCode: "EXPORT_FAILED",
        },
        {
          dir: outUnderSymParent,
          expectedCode: "EXPORT_FAILED",
        },
      ] as const) {
        const symRun = testRuntime({
          args: [
            "export",
            "--out",
            testCase.dir,
            "--hub-url",
            mockBaseUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
        });
        assert.equal(
          await runCli(symRun.runtime),
          1,
          `Expected symlink escape rejection for ${testCase.dir}`,
        );
        assert.equal(
          parseStructuredFailure(symRun.stderr()).data.code,
          testCase.expectedCode,
        );
        assert.deepStrictEqual(readdirSync(outsideDir), []);
      }

      // 3. Existing export items (non-empty, empty file/dir, unrelated same-name item) are protected without overwriting for both non-empty and 0-record exports.
      const existingOut = path.join(workDir, "existing-export");
      mkdirSync(path.join(existingOut, "attachments"), { recursive: true });
      writeFileSync(
        path.join(existingOut, "transcript.jsonl"),
        "OLD-JSONL\n",
        "utf8",
      );
      writeFileSync(
        path.join(existingOut, "attachments", "stale.bin"),
        "OLD-ATT",
        "utf8",
      );
      writeFileSync(path.join(existingOut, "keep.txt"), "KEEP_SIBLING", "utf8");

      for (const [mode, useStrict] of [
        ["ok", false],
        ["ok", true],
        ["empty", false],
        ["empty", true],
      ] as const) {
        mockMode = mode;
        const hitsBefore = mockExportHits;
        const conflictRun = testRuntime({
          args: [
            "export",
            "--out",
            existingOut,
            ...(useStrict ? ["--strict"] : []),
            "--hub-url",
            mockBaseUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
        });
        assert.equal(await runCli(conflictRun.runtime), 1);
        assert.equal(
          parseStructuredFailure(conflictRun.stderr()).data.code,
          "EXPORT_DESTINATION_EXISTS",
        );
        assert.equal(mockExportHits, hitsBefore);
      }
      assert.equal(
        readFileSync(path.join(existingOut, "transcript.jsonl"), "utf8"),
        "OLD-JSONL\n",
      );
      assert.equal(
        readFileSync(
          path.join(existingOut, "attachments", "stale.bin"),
          "utf8",
        ),
        "OLD-ATT",
      );
      assert.equal(
        readFileSync(path.join(existingOut, "keep.txt"), "utf8"),
        "KEEP_SIBLING",
      );

      // Text mode also reports EXPORT_DESTINATION_EXISTS with exit code 1.
      const textConflictRun = testRuntime({
        args: [
          "export",
          "--out",
          existingOut,
          "--output",
          "text",
          "--hub-url",
          mockBaseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(textConflictRun.runtime), 1);
      assert.match(textConflictRun.stderr(), /\[EXPORT_DESTINATION_EXISTS\]/u);

      // Empty transcript.jsonl, empty attachments/, and same-name unrelated dir/file are also protected.
      const emptyFileOut = path.join(workDir, "existing-empty-jsonl");
      mkdirSync(emptyFileOut, { recursive: true });
      writeFileSync(path.join(emptyFileOut, "transcript.jsonl"), "", "utf8");

      const emptyAttOut = path.join(workDir, "existing-empty-att");
      mkdirSync(path.join(emptyAttOut, "attachments"), { recursive: true });

      const namedDirTranscriptOut = path.join(workDir, "named-dir-transcript");
      mkdirSync(path.join(namedDirTranscriptOut, "transcript.jsonl"), {
        recursive: true,
      });
      writeFileSync(
        path.join(namedDirTranscriptOut, "transcript.jsonl", "notes.txt"),
        "UNRELATED_IN_DIR",
        "utf8",
      );

      for (const dir of [emptyFileOut, emptyAttOut, namedDirTranscriptOut]) {
        mockMode = "empty";
        const hitsBefore = mockExportHits;
        const r = testRuntime({
          args: [
            "export",
            "--out",
            dir,
            "--strict",
            "--hub-url",
            mockBaseUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
        });
        assert.equal(await runCli(r.runtime), 1);
        assert.equal(
          parseStructuredFailure(r.stderr()).data.code,
          "EXPORT_DESTINATION_EXISTS",
        );
        assert.equal(mockExportHits, hitsBefore);
      }
      assert.equal(
        readFileSync(path.join(emptyFileOut, "transcript.jsonl"), "utf8"),
        "",
      );
      assert.equal(
        existsSync(path.join(emptyAttOut, "transcript.jsonl")),
        false,
      );
      assert.equal(
        readFileSync(
          path.join(namedDirTranscriptOut, "transcript.jsonl", "notes.txt"),
          "utf8",
        ),
        "UNRELATED_IN_DIR",
      );

      // Unrelated-only directory: failed drop_att leaves keep.txt intact; successful export preserves keep.txt.
      const siblingOut = path.join(workDir, "unrelated-sibling-out");
      mkdirSync(siblingOut, { recursive: true });
      writeFileSync(path.join(siblingOut, "keep.txt"), "KEEP_ONLY", "utf8");

      mockMode = "drop_att";
      const failSibling = testRuntime({
        args: [
          "export",
          "--out",
          siblingOut,
          "--hub-url",
          mockBaseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(failSibling.runtime), 1);
      assert.equal(
        existsSync(path.join(siblingOut, "transcript.jsonl")),
        false,
      );
      assert.equal(existsSync(path.join(siblingOut, "attachments")), false);
      assert.equal(
        readFileSync(path.join(siblingOut, "keep.txt"), "utf8"),
        "KEEP_ONLY",
      );

      mockMode = "ok";
      const okSibling = testRuntime({
        args: [
          "export",
          "--out",
          siblingOut,
          "--hub-url",
          mockBaseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(okSibling.runtime), 0);
      assert.equal(
        readFileSync(path.join(siblingOut, "keep.txt"), "utf8"),
        "KEEP_ONLY",
      );
      assert.equal(
        Buffer.compare(readFileSync(path.join(siblingOut, validRel)), attBytes),
        0,
      );
      const leftoverEntries = readdirSync(workDir).filter(
        (name) => name.includes(".tmp-") || name.includes(".star-export"),
      );
      assert.deepStrictEqual(leftoverEntries, []);

      // 4. 0-record empty export against real Hub (new dir and unrelated-only dir) and rejecting subsequent conflict.
      const emptyOut = path.join(workDir, "empty-real-hub");
      const emptyRealRun = testRuntime({
        args: [
          "export",
          "--node",
          "node-does-not-exist",
          "--out",
          emptyOut,
          "--hub-url",
          hub.baseUrl,
          "--token",
          hub.readToken,
        ],
      });
      assert.equal(await runCli(emptyRealRun.runtime), 0);
      const emptyData = parseStructuredData<{
        readonly recordsCount: number;
        readonly gapsCount: number;
        readonly inlineAttachmentsDownloaded: number;
        readonly externalReferencesCount: number;
        readonly totalAttachmentBytes: number;
        readonly attachmentPaths: readonly string[];
      }>(emptyRealRun.stdout());
      assert.deepStrictEqual(emptyData, {
        outDir: emptyOut,
        transcriptPath: path.join(emptyOut, "transcript.jsonl"),
        recordsCount: 0,
        gapsCount: 0,
        inlineAttachmentsDownloaded: 0,
        externalReferencesCount: 0,
        totalAttachmentBytes: 0,
        attachmentPaths: [],
      });
      assert.equal(
        readFileSync(path.join(emptyOut, "transcript.jsonl"), "utf8"),
        "",
      );

      const emptySiblingOut = path.join(workDir, "empty-sibling-real-hub");
      mkdirSync(emptySiblingOut, { recursive: true });
      writeFileSync(
        path.join(emptySiblingOut, "keep.txt"),
        "ZERO_REC_SIBLING",
        "utf8",
      );
      const emptySiblingRun = testRuntime({
        args: [
          "export",
          "--from",
          "2099-01-01T00:00:00Z",
          "--to",
          "2099-01-02T00:00:00Z",
          "--strict",
          "--out",
          emptySiblingOut,
          "--hub-url",
          hub.baseUrl,
          "--token",
          hub.readToken,
        ],
      });
      assert.equal(await runCli(emptySiblingRun.runtime), 0);
      assert.equal(
        readFileSync(path.join(emptySiblingOut, "transcript.jsonl"), "utf8"),
        "",
      );
      assert.equal(
        existsSync(path.join(emptySiblingOut, "attachments")),
        false,
      );
      assert.equal(
        readFileSync(path.join(emptySiblingOut, "keep.txt"), "utf8"),
        "ZERO_REC_SIBLING",
      );

      // Re-exporting 0 records into emptySiblingOut (which now has empty transcript.jsonl) rejects with EXPORT_DESTINATION_EXISTS.
      const emptyConflictRun = testRuntime({
        args: [
          "export",
          "--from",
          "2099-01-01T00:00:00Z",
          "--to",
          "2099-01-02T00:00:00Z",
          "--strict",
          "--out",
          emptySiblingOut,
          "--hub-url",
          hub.baseUrl,
          "--token",
          hub.readToken,
        ],
      });
      assert.equal(await runCli(emptyConflictRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(emptyConflictRun.stderr()).data.code,
        "EXPORT_DESTINATION_EXISTS",
      );
      assert.equal(
        readFileSync(path.join(emptySiblingOut, "keep.txt"), "utf8"),
        "ZERO_REC_SIBLING",
      );
    },
  );

  void it(
    "returns INVALID_RESPONSE on HTTP 200 HTML or schema-mismatched JSON across all 8 queries and separates local FS write errors from HUB_UNREACHABLE",
    { timeout: 45_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-resp-"));
      let queryMode: "html" | "empty_json" = "html";
      const attBytes = Buffer.from("attachment-write-check", "utf8");
      const attSha = createHash("sha256").update(attBytes).digest("hex");

      const server = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (reqPath === "/api/v2/attachments/att_local_err") {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": String(attBytes.byteLength),
            "x-content-sha256": attSha,
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(attBytes);
          return;
        }
        if (queryMode === "html") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end("<html><body>upstream proxy page</body></html>");
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        });
        res.end("{}");
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("Expected TCP address");
      }
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      // Closed port to verify genuine network errors still map to HUB_UNREACHABLE.
      const closedServer = http.createServer();
      await new Promise<void>((resolve) =>
        closedServer.listen(0, "127.0.0.1", () => resolve()),
      );
      const closedAddr = closedServer.address();
      if (closedAddr === null || typeof closedAddr === "string") {
        throw new Error("Expected TCP address");
      }
      const closedUrl = `http://127.0.0.1:${String(closedAddr.port)}`;
      await new Promise<void>((resolve) => closedServer.close(() => resolve()));

      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          });
        } finally {
          rmSync(workDir, { recursive: true, force: true });
        }
      });

      const queryCommands: readonly (readonly string[])[] = [
        ["nodes"],
        ["node", "node-a"],
        ["models"],
        ["sessions"],
        ["session", "ses_1"],
        ["turn", "trn_1"],
        ["entry", "ent_1"],
        ["diagnostics"],
      ];

      for (const mode of ["html", "empty_json"] as const) {
        queryMode = mode;
        for (const args of queryCommands) {
          const jsonRun = testRuntime({
            args: [...args, "--hub-url", baseUrl, "--token", TEST_READ_TOKEN],
          });
          assert.equal(
            await runCli(jsonRun.runtime),
            1,
            `Expected exit code 1 (not 70) for ${args[0]} under mode=${mode}`,
          );
          assert.equal(jsonRun.stdout(), "");
          const parsed = parseStructuredFailure(jsonRun.stderr());
          assert.equal(parsed.data.code, "INVALID_RESPONSE");
          assert.equal(parsed.data.statusCode, 200);

          const textRun = testRuntime({
            args: [
              ...args,
              "--hub-url",
              baseUrl,
              "--token",
              TEST_READ_TOKEN,
              "--output",
              "text",
            ],
          });
          assert.equal(await runCli(textRun.runtime), 1);
          assert.match(textRun.stderr(), /\[INVALID_RESPONSE\]/u);
        }
      }

      // attachment --out <existingDir> -> WRITE_FAILED (NOT HUB_UNREACHABLE)
      const existingDir = path.join(workDir, "existing-dir");
      mkdirSync(existingDir, { recursive: true });
      const dirErrRun = testRuntime({
        args: [
          "attachment",
          "att_local_err",
          "--out",
          existingDir,
          "--hub-url",
          baseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(dirErrRun.runtime), 1);
      const dirErr = parseStructuredFailure(dirErrRun.stderr());
      assert.equal(dirErr.data.code, "WRITE_FAILED");
      assert.equal(dirErr.data.message.includes("Unable to reach Hub"), false);

      // attachment --out <path-under-regular-file> -> WRITE_FAILED (ENOTDIR)
      const regularFile = path.join(workDir, "regular-file");
      writeFileSync(regularFile, "not-a-dir", "utf8");
      const notDirRun = testRuntime({
        args: [
          "attachment",
          "att_local_err",
          "--out",
          path.join(regularFile, "child.bin"),
          "--hub-url",
          baseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(notDirRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(notDirRun.stderr()).data.code,
        "WRITE_FAILED",
      );

      // attachment --out <symlink> -> WRITE_FAILED
      const symTarget = path.join(workDir, "sym-target.bin");
      const symOut = path.join(workDir, "sym-out.bin");
      symlinkSync(symTarget, symOut);
      const symAttRun = testRuntime({
        args: [
          "attachment",
          "att_local_err",
          "--out",
          symOut,
          "--hub-url",
          baseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(symAttRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(symAttRun.stderr()).data.code,
        "WRITE_FAILED",
      );
      assert.equal(existsSync(symTarget), false);

      // export --out <existingFile> -> EXPORT_FAILED (NOT HUB_UNREACHABLE)
      const exportFileDest = testRuntime({
        args: [
          "export",
          "--out",
          regularFile,
          "--hub-url",
          baseUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(exportFileDest.runtime), 1);
      assert.equal(
        parseStructuredFailure(exportFileDest.stderr()).data.code,
        "EXPORT_FAILED",
      );

      // Closed Hub port still produces HUB_UNREACHABLE on attachment & export.
      const unreachAtt = testRuntime({
        args: [
          "attachment",
          "att_local_err",
          "--out",
          path.join(workDir, "never.bin"),
          "--hub-url",
          closedUrl,
          "--token",
          TEST_READ_TOKEN,
        ],
      });
      assert.equal(await runCli(unreachAtt.runtime), 1);
      assert.equal(
        parseStructuredFailure(unreachAtt.stderr()).data.code,
        "HUB_UNREACHABLE",
      );
    },
  );

  void it("rejects missing relativeExportPath and --strict gaps without clobbering existing exports or unrelated files", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-export-strict-"));
    let mode: "missing-path" | "with-gap" = "missing-path";
    let attachmentFetched = false;

    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname === "/api/v2/export/jsonl") {
        res.statusCode = 200;
        res.setHeader(
          HUB_ARCHIVE_PROTOCOL_HEADER,
          HUB_ARCHIVE_PROTOCOL_VERSION,
        );
        res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
        const baseRecord = {
          entryId: "ent_test_1",
          nodeId: "node_test_1",
          sessionId: "sess_test_1",
          turnId: "turn_test_1",
          sequence: 1,
          observedAt: "2026-04-01T00:00:01.000Z",
          source: "harness",
          harness: "codex",
          byteLength: 10,
          sessionLifecycle: "closed",
          sessionSummaryStatus: "closed",
          executionTarget: { harness: "codex", model: "gpt-5" },
          effortSelection: "harness_default",
          workspace: {
            mode: "inherit",
            requestedCwd: "/tmp",
            effectiveCwd: "/tmp",
            keepWorktree: false,
            worktreeRetained: false,
          },
          turnSeq: 1,
          turnStatus: "completed",
          turnHasTranscriptGap: mode === "with-gap",
        };
        if (mode === "missing-path") {
          res.end(
            `${JSON.stringify({
              ...baseRecord,
              kind: "attachment",
              role: "standalone",
              completeness: "complete",
              attachment: {
                attachmentId: "att_no_path",
                delivery: "inline_bytes",
                byteLength: 3,
                sha256: createHash("sha256").update("abc").digest("hex"),
              },
            })}\n`,
          );
          return;
        }
        res.end(
          `${JSON.stringify({
            ...baseRecord,
            kind: "gap",
            role: "gap",
            completeness: "missing_gap",
            contentText: "gap reason",
          })}\n`,
        );
        return;
      }
      if (reqUrl.pathname === "/api/v2/attachments/att_no_path") {
        attachmentFetched = true;
        res.statusCode = 200;
        res.setHeader(
          HUB_ARCHIVE_PROTOCOL_HEADER,
          HUB_ARCHIVE_PROTOCOL_VERSION,
        );
        res.setHeader("content-length", "3");
        res.end("abc");
        return;
      }
      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    t.after(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    });
    const addr = server.address() as { readonly port: number };
    const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

    const outDir = path.join(workDir, "out");
    mkdirSync(outDir, { recursive: true });
    const existingTranscript = path.join(outDir, "transcript.jsonl");
    const unrelatedFile = path.join(outDir, "keep-me.txt");
    writeFileSync(unrelatedFile, "do-not-delete", "utf8");

    mode = "missing-path";
    const missingPathRun = testRuntime({
      args: [
        "export",
        "--out",
        outDir,
        "--hub-url",
        baseUrl,
        "--token",
        TEST_READ_TOKEN,
      ],
    });
    assert.equal(await runCli(missingPathRun.runtime), 1);
    const missingFailure = parseStructuredFailure(missingPathRun.stderr()).data;
    assert.equal(missingFailure.code, "EXPORT_FAILED");
    assert.match(missingFailure.message, /relativeExportPath/u);
    assert.equal(attachmentFetched, false);
    assert.equal(existsSync(existingTranscript), false);
    assert.equal(readFileSync(unrelatedFile, "utf8"), "do-not-delete");

    mode = "with-gap";
    const strictRun = testRuntime({
      args: [
        "export",
        "--out",
        outDir,
        "--strict",
        "--hub-url",
        baseUrl,
        "--token",
        TEST_READ_TOKEN,
      ],
    });
    assert.equal(await runCli(strictRun.runtime), 1);
    assert.equal(
      parseStructuredFailure(strictRun.stderr()).data.code,
      "EXPORT_INCOMPLETE",
    );
    assert.equal(existsSync(existingTranscript), false);
    assert.equal(readFileSync(unrelatedFile, "utf8"), "do-not-delete");

    const nonStrictRun = testRuntime({
      args: [
        "export",
        "--out",
        outDir,
        "--hub-url",
        baseUrl,
        "--token",
        TEST_READ_TOKEN,
      ],
    });
    assert.equal(await runCli(nonStrictRun.runtime), 0);
    const data = parseStructuredData<{
      readonly recordsCount: number;
      readonly gapsCount: number;
    }>(nonStrictRun.stdout());
    assert.equal(data.recordsCount, 1);
    assert.equal(data.gapsCount, 1);
    assert.equal(readFileSync(unrelatedFile, "utf8"), "do-not-delete");
    const writtenTranscript = readFileSync(existingTranscript, "utf8");
    assert.ok(writtenTranscript.includes('"kind":"gap"'));

    // Subsequent export into the same directory refuses to overwrite transcript.jsonl.
    const conflictRun = testRuntime({
      args: [
        "export",
        "--out",
        outDir,
        "--hub-url",
        baseUrl,
        "--token",
        TEST_READ_TOKEN,
      ],
    });
    assert.equal(await runCli(conflictRun.runtime), 1);
    assert.equal(
      parseStructuredFailure(conflictRun.stderr()).data.code,
      "EXPORT_DESTINATION_EXISTS",
    );
    assert.equal(readFileSync(existingTranscript, "utf8"), writtenTranscript);
    assert.equal(readFileSync(unrelatedFile, "utf8"), "do-not-delete");
  });

  void it(
    "displays diagnostics-only node harness health via CLI and verifies CLI pagination & out-of-order lost sessions across timezones",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T18:00:00+08:00"; // 10:00:00Z
      const t1 = "2026-12-13T10:30:00Z";
      const t2 = "2026-12-13T10:30:00.500Z";
      const target = { harness: "codex", model: "gpt-5-codex" };
      const ws = {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };

      const b1 = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-diag-cli",
            sentAt: t1,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_cli_s1",
                session: {
                  sessionId: "ses_cli_tz_1",
                  nodeId: "node-diag-cli",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_cli_1",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
              {
                factHash: "h_cli_s2",
                session: {
                  sessionId: "ses_cli_tz_2",
                  nodeId: "node-diag-cli",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_cli_2a",
                  latestTurnStatus: "completed",
                  createdAt: t1,
                  updatedAt: t1,
                },
              },
              {
                factHash: "h_cli_s3",
                session: {
                  sessionId: "ses_cli_tz_3",
                  nodeId: "node-diag-cli",
                  lifecycle: "open",
                  summaryStatus: "idle",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_cli_3",
                  latestTurnStatus: "completed",
                  createdAt: t2,
                  updatedAt: t2,
                },
              },
            ],
            turns: [
              {
                factHash: "h_cli_t2a",
                turn: {
                  turnId: "trn_cli_2a",
                  sessionId: "ses_cli_tz_2",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: t1,
                  endedAt: t1,
                },
              },
            ],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
            diagnostics: {
              nodeId: "node-diag-cli",
              pid: 555,
              startedAt: t0,
              observedAt: t2,
              tracingEnabled: false,
              workerPool: {
                hits: 1,
                misses: 0,
                evictions: 0,
                managedProcesses: [],
              },
              phaseTimingsMs: {},
              storage: { dbBytes: 1024, blobBytes: 0, capacityBlocked: false },
              outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 0 },
              harnesses: [
                {
                  harness: "codex",
                  status: "auth_failed",
                  message: "Diag-only token expired",
                  observedAt: t2,
                },
              ],
              transcriptGapsCount: 0,
            },
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(b1.status, 200);

      // Out-of-order lost snapshot for ses_cli_tz_2 (turn 2 lost before turn 2 row arrives).
      const b2 = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-diag-cli",
            sentAt: t2,
            blobs: [],
            attachments: [],
            sessions: [
              {
                factHash: "h_cli_s2_lost",
                session: {
                  sessionId: "ses_cli_tz_2",
                  nodeId: "node-diag-cli",
                  lifecycle: "open",
                  summaryStatus: "lost",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: false,
                  turnCount: 2,
                  latestTurnId: "trn_cli_2b",
                  latestTurnStatus: "lost",
                  createdAt: t1,
                  updatedAt: t2,
                },
              },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(b2.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };
      const nodeText = testRuntime({
        args: ["node", "node-diag-cli", "--output", "text"],
        env,
      });
      assert.equal(await runCli(nodeText.runtime), 0);
      assert.match(nodeText.stdout(), /Harness codex: status=auth_failed/u);
      assert.match(nodeText.stdout(), /Diag-only token expired/u);

      const lostCli = testRuntime({
        args: ["sessions", "--node", "node-diag-cli", "--status", "lost"],
        env,
      });
      assert.equal(await runCli(lostCli.runtime), 0);
      const lostData = parseStructuredData<HubSessionsResponse>(
        lostCli.stdout(),
      );
      assert.deepStrictEqual(
        lostData.items.map((s) => s.sessionId),
        ["ses_cli_tz_2"],
      );
      const lostDirect = await client.api.v2.sessions.$get(
        { query: { nodeId: "node-diag-cli", summaryStatus: "lost" } },
        { headers: { authorization: `Bearer ${hub.readToken}` } },
      );
      assert.equal(lostDirect.status, 200);
      if (lostDirect.status === 200) {
        assert.deepStrictEqual(lostData, await lostDirect.json());
      }

      // Paginate sessions across t2 (with ms), t1 (no ms), t0 (+08:00) via CLI.
      const p1Run = testRuntime({
        args: ["sessions", "--node", "node-diag-cli", "--limit", "2"],
        env,
      });
      assert.equal(await runCli(p1Run.runtime), 0);
      const p1 = parseStructuredData<HubSessionsResponse>(p1Run.stdout());
      assert.deepStrictEqual(
        p1.items.map((s) => s.sessionId),
        ["ses_cli_tz_3", "ses_cli_tz_2"],
      );
      assert.ok(p1.nextCursor !== undefined);

      const p2Run = testRuntime({
        args: [
          "sessions",
          "--node",
          "node-diag-cli",
          "--limit",
          "2",
          "--cursor",
          p1.nextCursor,
        ],
        env,
      });
      assert.equal(await runCli(p2Run.runtime), 0);
      const p2 = parseStructuredData<HubSessionsResponse>(p2Run.stdout());
      assert.deepStrictEqual(
        p2.items.map((s) => s.sessionId),
        ["ses_cli_tz_1"],
      );
      assert.equal(p2.nextCursor, undefined);
    },
  );

  void it(
    "matches Hub API, star-hub nodes, and star-hub node harness health conclusions across JSON and text while preserving raw detail snapshots",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const tOlderUtc = "2026-12-13T10:00:00.000Z";
      const tOlderOffset = "2026-12-13T18:00:00+08:00";
      const tNewerUtc = "2026-12-13T10:05:00Z";
      const tNewerOffset = "2026-12-13T18:05:00+08:00";

      const ingestRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-parity",
            sentAt: tNewerUtc,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
            catalog: {
              nodeId: "node-parity",
              observedAt: tNewerUtc,
              harnesses: [
                {
                  harness: "opencode",
                  status: "ready",
                  version: "2.4.5",
                  observedAt: tNewerOffset,
                },
                {
                  harness: "codex",
                  status: "ready",
                  version: "0.177.0",
                  observedAt: tOlderOffset,
                },
                {
                  harness: "mcode",
                  status: "ready",
                  observedAt: tOlderUtc,
                },
              ],
              models: [],
            },
            diagnostics: {
              nodeId: "node-parity",
              pid: 777,
              startedAt: tOlderUtc,
              observedAt: tNewerUtc,
              tracingEnabled: false,
              workerPool: {
                hits: 0,
                misses: 0,
                evictions: 0,
                managedProcesses: [],
              },
              phaseTimingsMs: {},
              storage: { dbBytes: 1024, blobBytes: 0, capacityBlocked: false },
              outbox: { pendingCount: 0, pendingBytes: 0, ackedCount: 0 },
              harnesses: [
                {
                  harness: "codex",
                  status: "protocol_error",
                  version: "0.177.0",
                  message: "Diagnostics tie-break win",
                  observedAt: tOlderUtc,
                },
                {
                  harness: "opencode",
                  status: "spawn_failed",
                  observedAt: tOlderUtc,
                },
                {
                  harness: "agy",
                  status: "auth_failed",
                  message: "Diagnostics only",
                  observedAt: tNewerUtc,
                },
              ],
              transcriptGapsCount: 0,
            },
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ingestRes.status, 200);

      // Single-source catalog-only node to verify API + CLI parity when diagnostics is absent.
      const ingestCatalogOnlyRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-catalog-only",
            sentAt: tNewerUtc,
            blobs: [],
            attachments: [],
            sessions: [],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
            catalog: {
              nodeId: "node-catalog-only",
              observedAt: tNewerUtc,
              harnesses: [
                {
                  harness: "opencode",
                  status: "ready",
                  version: "2.4.5",
                  observedAt: tNewerOffset,
                },
                {
                  harness: "agy",
                  status: "auth_failed",
                  observedAt: tOlderUtc,
                },
              ],
              models: [],
            },
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ingestCatalogOnlyRes.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };
      const apiNodesRes = await client.api.v2.nodes.$get(undefined, {
        headers: { authorization: `Bearer ${hub.readToken}` },
      });
      assert.equal(apiNodesRes.status, 200);
      if (apiNodesRes.status !== 200) return;
      const apiNodes = await apiNodesRes.json();

      const cliNodesJson = testRuntime({ args: ["nodes"], env });
      assert.equal(await runCli(cliNodesJson.runtime), 0);
      const nodesJson = parseStructuredData<HubNodesResponse>(
        cliNodesJson.stdout(),
      );
      assert.deepStrictEqual(nodesJson, apiNodes);

      for (const nodeId of ["node-parity", "node-catalog-only"]) {
        const apiNodeRes = await client.api.v2.nodes[":nodeId"].$get(
          { param: { nodeId } },
          { headers: { authorization: `Bearer ${hub.readToken}` } },
        );
        assert.equal(apiNodeRes.status, 200);
        if (apiNodeRes.status !== 200) return;
        const apiNode = await apiNodeRes.json();

        const cliNodeJson = testRuntime({
          args: ["node", nodeId],
          env,
        });
        assert.equal(await runCli(cliNodeJson.runtime), 0);
        const nodeJson = parseStructuredData<HubNodeDetailResponse>(
          cliNodeJson.stdout(),
        );

        const apiListItem = apiNodes.items.find((n) => n.nodeId === nodeId);
        assert.ok(apiListItem !== undefined);
        assert.deepStrictEqual(apiNode.harnesses, apiListItem.harnesses);
        assert.deepStrictEqual(nodeJson, apiNode);
      }

      const cliParityNodeJson = testRuntime({
        args: ["node", "node-parity"],
        env,
      });
      assert.equal(await runCli(cliParityNodeJson.runtime), 0);
      const nodeJson = parseStructuredData<HubNodeDetailResponse>(
        cliParityNodeJson.stdout(),
      );
      assert.equal(
        nodeJson.catalog?.harnesses.find((h) => h.harness === "codex")?.status,
        "ready",
      );
      assert.equal(
        nodeJson.diagnostics?.harnesses.find((h) => h.harness === "opencode")
          ?.status,
        "spawn_failed",
      );

      const cliNodesText = testRuntime({
        args: ["nodes", "--node", "node-parity", "--output", "text"],
        env,
      });
      assert.equal(await runCli(cliNodesText.runtime), 0);

      const cliNodeText = testRuntime({
        args: ["node", "node-parity", "--output", "text"],
        env,
      });
      assert.equal(await runCli(cliNodeText.runtime), 0);

      const nodesHarnessLines = extractHarnessLines(cliNodesText.stdout());
      const nodeHarnessLines = extractHarnessLines(cliNodeText.stdout());
      assert.deepStrictEqual(nodeHarnessLines, nodesHarnessLines);
      assert.deepStrictEqual(
        nodesHarnessLines.map((line) => line.trim()),
        [
          `Harness agy: status=auth_failed observedAt=${tNewerUtc} message=Diagnostics only`,
          `Harness codex: status=protocol_error version=0.177.0 observedAt=${tOlderUtc} message=Diagnostics tie-break win`,
          `Harness mcode: status=ready observedAt=${tOlderUtc}`,
          `Harness opencode: status=ready version=2.4.5 observedAt=${tNewerOffset}`,
        ],
      );

      const cliCatalogOnlyNodesText = testRuntime({
        args: ["nodes", "--node", "node-catalog-only", "--output", "text"],
        env,
      });
      assert.equal(await runCli(cliCatalogOnlyNodesText.runtime), 0);
      const cliCatalogOnlyNodeText = testRuntime({
        args: ["node", "node-catalog-only", "--output", "text"],
        env,
      });
      assert.equal(await runCli(cliCatalogOnlyNodeText.runtime), 0);
      assert.deepStrictEqual(
        extractHarnessLines(cliCatalogOnlyNodeText.stdout()),
        extractHarnessLines(cliCatalogOnlyNodesText.stdout()),
      );
    },
  );

  void it(
    "renders interrupted thought fragments, summaries, counts-only, and gap entries truthfully via transcript and entry while keeping session and turn overviews slim",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const client = hc<HubApi>(hub.baseUrl);
      const t0 = "2026-12-13T11:00:00.000Z";
      const target = { harness: "codex", model: "gpt-5-codex" };
      const ws = {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };
      const partialBuf = Buffer.from("hmm", "utf8");
      const summaryBuf = Buffer.from("sum", "utf8");
      const fullBuf = Buffer.from("verified thought", "utf8");

      const ingestRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-thoughts",
            sentAt: t0,
            blobs: [
              {
                blobHash: sha256Hex("hmm"),
                byteLength: partialBuf.byteLength,
                encoding: "base64",
                contentBase64: partialBuf.toString("base64"),
              },
              {
                blobHash: sha256Hex("sum"),
                byteLength: summaryBuf.byteLength,
                encoding: "base64",
                contentBase64: summaryBuf.toString("base64"),
              },
              {
                blobHash: sha256Hex("verified thought"),
                byteLength: fullBuf.byteLength,
                encoding: "base64",
                contentBase64: fullBuf.toString("base64"),
              },
            ],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_thought_cli"),
                session: {
                  sessionId: "ses_thought_cli",
                  nodeId: "node-thoughts",
                  lifecycle: "open",
                  summaryStatus: "interrupted",
                  executionTarget: target,
                  effortSelection: "harness_default",
                  workspace: ws,
                  archiveMode: "hub",
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: "trn_thought_cli",
                  latestTurnStatus: "interrupted",
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_thought_cli"),
                turn: {
                  turnId: "trn_thought_cli",
                  sessionId: "ses_thought_cli",
                  turnSeq: 1,
                  status: "interrupted",
                  requestedTarget: target,
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "unknown",
                  hasTranscriptGap: true,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_th_partial_delta"),
                entry: {
                  entryId: "ent_th_partial_delta",
                  sessionId: "ses_thought_cli",
                  sequence: 1,
                  turnId: "trn_thought_cli",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "thought",
                  role: "delta",
                  contentBlobHash: sha256Hex("hmm"),
                  byteLength: partialBuf.byteLength,
                  completeness: "partial_interrupted",
                },
              },
              {
                factHash: sha256Hex("ent_th_sum_partial"),
                entry: {
                  entryId: "ent_th_sum_partial",
                  sessionId: "ses_thought_cli",
                  sequence: 2,
                  turnId: "trn_thought_cli",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "thought_summary",
                  role: "delta",
                  contentBlobHash: sha256Hex("sum"),
                  byteLength: summaryBuf.byteLength,
                  completeness: "partial_interrupted",
                },
              },
              {
                factHash: sha256Hex("ent_th_counts"),
                entry: {
                  entryId: "ent_th_counts",
                  sessionId: "ses_thought_cli",
                  sequence: 3,
                  turnId: "trn_thought_cli",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "thought",
                  role: "standalone",
                  byteLength: 0,
                  completeness: "empty",
                  nativePayload: { reasoningTokensOnly: 42 },
                },
              },
              {
                factHash: sha256Hex("ent_th_gap"),
                entry: {
                  entryId: "ent_th_gap",
                  sessionId: "ses_thought_cli",
                  sequence: 4,
                  turnId: "trn_thought_cli",
                  observedAt: t0,
                  source: "star",
                  kind: "thought",
                  role: "gap",
                  byteLength: 0,
                  completeness: "missing_gap",
                  summary: "Thought stream interrupted before completion",
                },
              },
              {
                factHash: sha256Hex("ent_th_full"),
                entry: {
                  entryId: "ent_th_full",
                  sessionId: "ses_thought_cli",
                  sequence: 5,
                  turnId: "trn_thought_cli",
                  observedAt: t0,
                  source: "harness",
                  harness: "codex",
                  kind: "thought",
                  role: "final",
                  contentBlobHash: sha256Hex("verified thought"),
                  byteLength: fullBuf.byteLength,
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
      assert.equal(ingestRes.status, 200);

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };

      const sessionText = testRuntime({
        args: ["session", "ses_thought_cli", "--output", "text"],
        env,
      });
      assert.equal(await runCli(sessionText.runtime), 0);
      assert.match(sessionText.stdout(), /transcriptEntries=5/u);
      assert.match(sessionText.stdout(), /transcriptGaps=1/u);
      assert.equal(
        sessionText.stdout().includes("ent_th_partial_delta"),
        false,
      );

      const turnText = testRuntime({
        args: ["turn", "trn_thought_cli", "--output", "text"],
        env,
      });
      assert.equal(await runCli(turnText.runtime), 0);
      assert.match(turnText.stdout(), /transcriptEntries=5/u);
      assert.match(turnText.stdout(), /transcriptGaps=1/u);
      assert.equal(turnText.stdout().includes("ent_th_partial_delta"), false);

      const sessionTranscriptText = testRuntime({
        args: ["transcript", "ses_thought_cli", "--output", "text"],
        env,
      });
      assert.equal(await runCli(sessionTranscriptText.runtime), 0);

      const turnTranscriptText = testRuntime({
        args: ["transcript", "trn_thought_cli", "--output", "text"],
        env,
      });
      assert.equal(await runCli(turnTranscriptText.runtime), 0);

      for (const output of [
        sessionTranscriptText.stdout(),
        turnTranscriptText.stdout(),
      ]) {
        const lines = output.split("\n");
        const partialLine = lines.find((l) =>
          l.includes("ent_th_partial_delta"),
        );
        assert.ok(partialLine !== undefined);
        assert.equal(partialLine.includes("full-text"), false);
        assert.match(partialLine, /role=delta/u);
        assert.match(partialLine, /completeness=partial_interrupted/u);

        const sumPartialLine = lines.find((l) =>
          l.includes("ent_th_sum_partial"),
        );
        assert.ok(sumPartialLine !== undefined);
        assert.equal(sumPartialLine.includes("full-text"), false);
        assert.equal(sumPartialLine.includes("summary-only"), false);

        const countsLine = lines.find((l) => l.includes("ent_th_counts"));
        assert.ok(countsLine !== undefined);
        assert.match(countsLine, /thought \(counts-only\/no-text\)/u);

        const gapLine = lines.find((l) => l.includes("ent_th_gap"));
        assert.ok(gapLine !== undefined);
        assert.equal(gapLine.includes("full-text"), false);
        assert.match(gapLine, /missing-gap\/no-text/u);

        const fullLine = lines.find((l) => l.includes("ent_th_full"));
        assert.ok(fullLine !== undefined);
        assert.match(fullLine, /thought \(full-text\)/u);
      }

      const partialEntryText = testRuntime({
        args: ["entry", "ent_th_partial_delta", "--output", "text"],
        env,
      });
      assert.equal(await runCli(partialEntryText.runtime), 0);
      assert.equal(partialEntryText.stdout().includes("full-text"), false);
      assert.match(partialEntryText.stdout(), /Content: hmm/u);
      assert.match(
        partialEntryText.stdout(),
        /Completeness: partial_interrupted byteLength=3/u,
      );

      const gapEntryText = testRuntime({
        args: ["entry", "ent_th_gap", "--output", "text"],
        env,
      });
      assert.equal(await runCli(gapEntryText.runtime), 0);
      assert.equal(gapEntryText.stdout().includes("full-text"), false);
      assert.match(
        gapEntryText.stdout(),
        /Summary: Thought stream interrupted before completion/u,
      );
      assert.match(gapEntryText.stdout(), /Content: \(none\)/u);
    },
  );

  void it(
    "preserves field-level validation reasons (nodes --limit 1001), reuses protocol export date validation, and separates errors, invalid bodies, and valid empty results",
    { timeout: 30_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-err-"));
      const emptyHub = await startBuiltHubServer();
      const backupHub = await startBuiltHubServer({
        ingestToken: "backup-ingest-token",
        readToken: "backup-read-token",
      });

      let mockMode:
        | "html_empty_200"
        | "json_200"
        | "missing_content_type_200"
        | "bad_gateway_502" = "html_empty_200";
      const badProxy = http.createServer((_req, res) => {
        if (mockMode === "html_empty_200") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end("");
          return;
        }
        if (mockMode === "json_200") {
          res.writeHead(200, {
            "content-type": "application/json",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end('{"error":"soft-200"}');
          return;
        }
        if (mockMode === "missing_content_type_200") {
          res.writeHead(200, {
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end("");
          return;
        }
        res.writeHead(502, {
          "content-type": "text/html; charset=utf-8",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        });
        res.end("<html><body>502 Bad Gateway</body></html>");
      });
      await new Promise<void>((resolve, reject) => {
        badProxy.once("error", reject);
        badProxy.listen(0, "127.0.0.1", () => resolve());
      });
      const proxyAddr = badProxy.address();
      if (proxyAddr === null || typeof proxyAddr === "string") {
        throw new Error("Expected TCP address");
      }
      const proxyUrl = `http://127.0.0.1:${String(proxyAddr.port)}`;

      t.after(async () => {
        try {
          await emptyHub.stop();
        } finally {
          try {
            await backupHub.stop();
          } finally {
            try {
              await new Promise<void>((resolve) => {
                badProxy.close(() => resolve());
                badProxy.closeAllConnections();
              });
            } finally {
              rmSync(workDir, { recursive: true, force: true });
            }
          }
        }
      });

      const backupEnv = {
        STAR_HUB_READ_URL: backupHub.baseUrl,
        STAR_HUB_READ_TOKEN: backupHub.readToken,
      };

      // 1. Reproduce `nodes --limit 1001` against real Hub: must preserve field-level limit 1000 in JSON & text without fallback.
      for (const modeArgs of [[], ["--output", "text"]] as const) {
        const limitFail = testRuntime({
          args: [
            "nodes",
            "--limit",
            "1001",
            "--hub-url",
            emptyHub.baseUrl,
            "--token",
            emptyHub.readToken,
            ...modeArgs,
          ],
          env: backupEnv,
        });
        assert.equal(await runCli(limitFail.runtime), 1);
        assert.equal(limitFail.stdout(), "");
        if (modeArgs.length === 0) {
          const fail = parseStructuredFailure(limitFail.stderr());
          assert.equal(fail.data.code, "BAD_REQUEST");
          assert.equal(fail.data.statusCode, 400);
          assert.match(fail.data.message, /limit/u);
          assert.match(fail.data.message, /1000/u);
        } else {
          assert.match(limitFail.stderr(), /\[BAD_REQUEST\]/u);
          assert.match(limitFail.stderr(), /limit/u);
          assert.match(limitFail.stderr(), /1000/u);
        }
      }

      // 2. Export time-range validation reuses @star/protocol rule across timezone formats.
      const invalidRangeOut = path.join(workDir, "invalid-range-out");
      const invalidExportRange = testRuntime({
        args: [
          "export",
          "--from",
          "2026-12-13T18:00:01+08:00",
          "--to",
          "2026-12-13T10:00:00Z",
          "--out",
          invalidRangeOut,
          "--hub-url",
          emptyHub.baseUrl,
          "--token",
          emptyHub.readToken,
        ],
        env: backupEnv,
      });
      assert.equal(await runCli(invalidExportRange.runtime), 1);
      const rangeFail = parseStructuredFailure(invalidExportRange.stderr());
      assert.equal(rangeFail.data.code, "BAD_REQUEST");
      assert.match(
        rangeFail.data.message,
        /`from` timestamp must be earlier than or equal to `to`\./u,
      );
      assert.equal(existsSync(invalidRangeOut), false);

      const equalInstantExportOut = path.join(workDir, "equal-instant-out");
      const equalInstantExport = testRuntime({
        args: [
          "export",
          "--from",
          "2026-12-13T18:00:00+08:00",
          "--to",
          "2026-12-13T10:00:00Z",
          "--out",
          equalInstantExportOut,
          "--hub-url",
          emptyHub.baseUrl,
          "--token",
          emptyHub.readToken,
        ],
        env: backupEnv,
      });
      assert.equal(await runCli(equalInstantExport.runtime), 0);
      assert.equal(
        readFileSync(
          path.join(equalInstantExportOut, "transcript.jsonl"),
          "utf8",
        ),
        "",
      );

      // 3. Valid empty query results succeed cleanly on an empty Hub (not treated as errors).
      for (const emptyArgs of [["nodes"], ["models"], ["sessions"]] as const) {
        const okEmpty = testRuntime({
          args: [
            ...emptyArgs,
            "--hub-url",
            emptyHub.baseUrl,
            "--token",
            emptyHub.readToken,
          ],
          env: backupEnv,
        });
        assert.equal(await runCli(okEmpty.runtime), 0);
        const body = parseStructuredData<{
          readonly items: readonly unknown[];
          readonly totalCount: number;
        }>(okEmpty.stdout());
        assert.deepStrictEqual(body.items, []);
        assert.equal(body.totalCount, 0);
      }

      // 4. Invalid HTTP 200 non-NDJSON or missing Content-Type bodies must fail as INVALID_RESPONSE, never empty export.
      for (const mode of [
        "html_empty_200",
        "json_200",
        "missing_content_type_200",
      ] as const) {
        mockMode = mode;
        const badExportOut = path.join(workDir, `bad-export-${mode}`);
        const badExport = testRuntime({
          args: [
            "export",
            "--out",
            badExportOut,
            "--hub-url",
            proxyUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
          env: backupEnv,
        });
        assert.equal(await runCli(badExport.runtime), 1);
        const fail = parseStructuredFailure(badExport.stderr());
        assert.equal(fail.data.code, "INVALID_RESPONSE");
        assert.equal(fail.data.statusCode, 200);
        assert.equal(existsSync(badExportOut), false);
      }

      // 5. HTTP 502 error response must return HTTP_ERROR 502 on queries and export, never valid empty result.
      mockMode = "bad_gateway_502";
      for (const args of [
        ["nodes"],
        ["export", "--out", path.join(workDir, "out-502")],
      ] as const) {
        const errRun = testRuntime({
          args: [...args, "--hub-url", proxyUrl, "--token", TEST_READ_TOKEN],
          env: backupEnv,
        });
        assert.equal(await runCli(errRun.runtime), 1);
        const fail = parseStructuredFailure(errRun.stderr());
        assert.equal(fail.data.code, "HTTP_ERROR");
        assert.equal(fail.data.statusCode, 502);
      }
    },
  );

  void it(
    "returns exit code 1 and structured v3 ABORTED failure across pre-request, chunked non-200 body reading, and 200 streaming aborts on export, attachment, and queries",
    { timeout: 30_000 },
    async (t) => {
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-abort-400-"));
      let pendingAbort: (() => void) | undefined;
      let serverBehavior:
        | "non_200"
        | "export_att_non_200"
        | "stream_200_pause" = "non_200";

      const validExportRecord: HubExportRecord = {
        entryId: "ent_abort_att",
        sessionId: "ses_abort_att",
        sequence: 1,
        turnId: "trn_abort_att",
        observedAt: "2026-12-13T10:00:00.000Z",
        source: "harness",
        kind: "attachment",
        role: "standalone",
        byteLength: 12,
        completeness: "complete",
        nodeId: "node-abort",
        sessionLifecycle: "open",
        sessionSummaryStatus: "idle",
        executionTarget: { harness: "codex", model: "gpt-5-codex" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: "/repo",
          effectiveCwd: "/repo",
          keepWorktree: false,
          worktreeRetained: false,
        },
        attachment: {
          attachmentId: "att_abort_400",
          delivery: "inline_bytes",
          byteLength: 12,
          sha256: sha256Hex("hello-world!"),
          relativeExportPath: "attachments/att_abort_400-data.bin",
        },
      };

      const schedulePendingAbort = () => {
        const trigger = pendingAbort;
        if (trigger !== undefined) {
          setTimeout(trigger, 40);
        }
      };

      const server = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (
          serverBehavior === "stream_200_pause" &&
          reqPath === "/api/v2/export/jsonl"
        ) {
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            "transfer-encoding": "chunked",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.write(
            `${JSON.stringify(validExportRecord)}\n`,
            schedulePendingAbort,
          );
          return;
        }
        if (
          serverBehavior === "stream_200_pause" &&
          reqPath === "/api/v2/attachments/att_abort_400"
        ) {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "content-length": "12",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.write("hello", schedulePendingAbort);
          return;
        }
        if (
          serverBehavior === "export_att_non_200" &&
          reqPath === "/api/v2/export/jsonl"
        ) {
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(`${JSON.stringify(validExportRecord)}\n`);
          return;
        }
        if (
          reqPath === "/api/v2/export/jsonl" ||
          reqPath === "/api/v2/attachments/att_abort_400" ||
          reqPath === "/api/v2/nodes"
        ) {
          res.writeHead(400, {
            "content-type": "application/json",
            "transfer-encoding": "chunked",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          // Hold the error body open mid-JSON so await response.json() is blocked when abort triggers.
          res.write(
            '{"code":"BAD_REQUEST","message":"partial',
            schedulePendingAbort,
          );
          return;
        }
        res.statusCode = 404;
        res.end();
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const addr = server.address();
      if (addr === null || typeof addr === "string") {
        throw new Error("Expected TCP address");
      }
      const baseUrl = `http://127.0.0.1:${String(addr.port)}`;

      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          });
        } finally {
          rmSync(workDir, { recursive: true, force: true });
        }
      });

      const abortReasons: readonly {
        readonly label: string;
        readonly trigger: (controller: AbortController) => void;
      }[] = [
        { label: "default-abort", trigger: (c) => c.abort() },
        { label: "sigint-reason", trigger: (c) => c.abort("SIGINT") },
        {
          label: "custom-error-reason",
          trigger: (c) => c.abort(new Error("user-cancelled")),
        },
      ];

      for (const reasonCase of abortReasons) {
        const scenarios: readonly {
          readonly name: string;
          readonly behavior: "non_200" | "export_att_non_200";
          readonly makeArgs: (targetPath: string) => readonly string[];
          readonly targetPath: string;
        }[] = [
          {
            name: "export-400",
            behavior: "non_200",
            targetPath: path.join(workDir, `export-400-${reasonCase.label}`),
            makeArgs: (targetPath) => [
              "export",
              "--out",
              targetPath,
              "--hub-url",
              baseUrl,
              "--token",
              TEST_READ_TOKEN,
            ],
          },
          {
            name: "attachment-400",
            behavior: "non_200",
            targetPath: path.join(workDir, `att-400-${reasonCase.label}.bin`),
            makeArgs: (targetPath) => [
              "attachment",
              "att_abort_400",
              "--out",
              targetPath,
              "--hub-url",
              baseUrl,
              "--token",
              TEST_READ_TOKEN,
            ],
          },
          {
            name: "export-attachment-400",
            behavior: "export_att_non_200",
            targetPath: path.join(
              workDir,
              `export-att-400-${reasonCase.label}`,
            ),
            makeArgs: (targetPath) => [
              "export",
              "--out",
              targetPath,
              "--hub-url",
              baseUrl,
              "--token",
              TEST_READ_TOKEN,
            ],
          },
        ];

        for (const scenario of scenarios) {
          serverBehavior = scenario.behavior;
          const controller = new AbortController();
          pendingAbort = () => reasonCase.trigger(controller);
          await assertAbortedCliRun({
            label: `${scenario.name}:${reasonCase.label}`,
            args: scenario.makeArgs(scenario.targetPath),
            signal: controller.signal,
            absentPath: scenario.targetPath,
          });
          pendingAbort = undefined;
        }
      }

      // Query non-200 body abort with custom reason must also report ABORTED (not BAD_REQUEST).
      serverBehavior = "non_200";
      const queryController = new AbortController();
      pendingAbort = () => queryController.abort("SIGINT");
      await assertAbortedCliRun({
        label: "nodes-400:sigint-reason",
        args: ["nodes", "--hub-url", baseUrl, "--token", TEST_READ_TOKEN],
        signal: queryController.signal,
      });
      pendingAbort = undefined;

      // 200 streaming aborts and pre-request aborts must also exit 1 with structured ABORTED.
      serverBehavior = "stream_200_pause";
      for (const streamCase of [
        {
          name: "export-200-stream",
          targetPath: path.join(workDir, "export-200-stream"),
          makeArgs: (targetPath: string) => [
            "export",
            "--out",
            targetPath,
            "--hub-url",
            baseUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
        },
        {
          name: "attachment-200-stream",
          targetPath: path.join(workDir, "att-200-stream.bin"),
          makeArgs: (targetPath: string) => [
            "attachment",
            "att_abort_400",
            "--out",
            targetPath,
            "--hub-url",
            baseUrl,
            "--token",
            TEST_READ_TOKEN,
          ],
        },
      ]) {
        const streamController = new AbortController();
        pendingAbort = () => streamController.abort("SIGINT");
        await assertAbortedCliRun({
          label: streamCase.name,
          args: streamCase.makeArgs(streamCase.targetPath),
          signal: streamController.signal,
          absentPath: streamCase.targetPath,
        });
        pendingAbort = undefined;

        const preAborted = new AbortController();
        preAborted.abort("SIGINT");
        await assertAbortedCliRun({
          label: `${streamCase.name}-pre-aborted`,
          args: streamCase.makeArgs(`${streamCase.targetPath}-pre`),
          signal: preAborted.signal,
          absentPath: `${streamCase.targetPath}-pre`,
        });
      }

      const residuals = readdirSync(workDir).filter(
        (name) => name.includes(".tmp-") || name.includes(".star-hub-export-"),
      );
      assert.deepStrictEqual(residuals, []);
    },
  );

  void it(
    "rejects all star-hub commands and discovery flags under STAR_MANAGED without network or filesystem side effects",
    { timeout: 30_000 },
    async (t) => {
      const trap = await startExternalTrapServer();
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-managed-"));
      t.after(async () => {
        try {
          await trap.close();
        } finally {
          rmSync(workDir, { recursive: true, force: true });
        }
      });

      const exportTargetDir = path.join(workDir, "must-not-be-created");
      const managedEnv = {
        STAR_MANAGED: "1",
        STAR_HUB_READ_URL: trap.url,
        STAR_HUB_READ_TOKEN: TEST_READ_TOKEN,
      };

      for (const args of [
        [],
        ["--unknown-flag"],
        ["--help"],
        ["-h"],
        ["--version"],
        ["-V"],
        ["--schema"],
        ["nodes"],
        ["sessions"],
        ["session", "ses_1"],
        ["export", "--out", exportTargetDir],
      ]) {
        const res = testRuntime({ args, env: managedEnv });
        assert.equal(
          await runCli(res.runtime),
          1,
          `Expected exitCode=1 for star-hub managed args=${JSON.stringify(args)}`,
        );
        assert.equal(res.stdout(), "");
        const err = parseStructuredFailure(res.stderr());
        assert.equal(err.variant, "managedForbidden");
        assert.equal(err.data.code, "MANAGED_RECURSION_FORBIDDEN");
      }

      const textRes = testRuntime({
        args: ["nodes", "--output", "text"],
        env: { ...managedEnv, STAR_MANAGED: "true" },
      });
      assert.equal(await runCli(textRes.runtime), 1);
      assert.equal(textRes.stdout(), "");
      const textManagedErr = JSON.parse(textRes.stderr()) as {
        readonly schemaVersion: string;
        readonly outputMode: string;
        readonly kind: string;
        readonly variant: string;
        readonly data: { readonly code: string };
      };
      assert.equal(textManagedErr.schemaVersion, "3");
      assert.equal(textManagedErr.outputMode, "structured");
      assert.equal(textManagedErr.kind, "failure");
      assert.equal(textManagedErr.variant, "managedForbidden");
      assert.equal(textManagedErr.data.code, "MANAGED_RECURSION_FORBIDDEN");

      assert.equal(trap.requestCount(), 0);
      assert.equal(existsSync(exportTargetDir), false);
    },
  );

  void it(
    "redacts STAR_HUB_READ_TOKEN / --token in HTTP failures and exits 0 silently on stdout EPIPE",
    { timeout: 30_000 },
    async (t) => {
      const secretReadToken = "hub_read_sensitive_token_xyz_123";
      const echoingServer = http.createServer((_req, res) => {
        res.writeHead(401, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        });
        res.end(
          JSON.stringify({
            code: "UNAUTHORIZED",
            message: `Invalid token received: ${secretReadToken}`,
          }),
        );
      });
      await new Promise<void>((resolve) =>
        echoingServer.listen(0, "127.0.0.1", resolve),
      );
      t.after(async () => {
        await new Promise<void>((resolve) =>
          echoingServer.close(() => resolve()),
        );
      });
      const address = echoingServer.address();
      assert.ok(address !== null && typeof address !== "string");
      const hubUrl = `http://127.0.0.1:${String(address.port)}`;

      const errRes = testRuntime({
        args: ["nodes", "--hub-url", hubUrl, "--token", secretReadToken],
      });
      assert.equal(await runCli(errRes.runtime), 1);
      assert.equal(errRes.stderr().includes(secretReadToken), false);
      assert.match(errRes.stderr(), /\[REDACTED\]/u);

      // Managed rejection with failing stderr write stays exit 1 (never 70).
      const brokenManagedRuntime: CliRuntime = {
        argv: ["node", identity.commandName, "nodes"],
        cwd: process.cwd(),
        env: { STAR_MANAGED: "1" },
        identity,
        write: () => {
          throw new Error("stderr EPIPE");
        },
      };
      assert.equal(await runCli(brokenManagedRuntime), 1);

      // Subprocess broken stdout pipe exits 0 silently without uncaught EPIPE stack traces.
      const pkgRoot = path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../..",
      );
      const child = spawn(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          path.join(pkgRoot, "src", "cli.ts"),
          "--schema",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let childStderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        childStderr += chunk;
      });
      child.stdout.once("data", () => {
        child.stdout.destroy();
      });
      const exitCode = await new Promise<number>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code) => resolve(code ?? 1));
      });
      assert.equal(exitCode, 0, childStderr);
      assert.equal(childStderr, "");
    },
  );

  void it(
    "streams archived milestones via star-hub logs with prefix dual lookup, scoping, batch continuation, partial-failure safety, empty streams, and text mode",
    { timeout: 60_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };
      const t0 = "2026-12-16T02:00:00.000Z";
      const secretBody = "SECRET_BODY_DO_NOT_LEAK_IN_LOGS";
      const secretBuf = Buffer.from(secretBody, "utf8");
      const secretHash = sha256Hex(secretBuf);

      const milestones: NonNullable<TestBatchInput["milestones"]>[number][] = [
        {
          factHash: sha256Hex("hub_log_1"),
          milestone: {
            milestoneId: "hub_log_1",
            sessionId: "ses_hub_logs_1",
            sequence: 1,
            kind: "session.created",
            observedAt: t0,
            summary: "Session created",
          },
        },
      ];
      for (let seq = 2; seq <= 1050; seq += 1) {
        const turnId = seq <= 550 ? "trn_hub_logs_1" : "trn_hub_logs_2";
        milestones.push({
          factHash: sha256Hex(`hub_log_${String(seq)}`),
          milestone: {
            milestoneId: `hub_log_${String(seq)}`,
            sessionId: "ses_hub_logs_1",
            sequence: seq,
            turnId,
            kind: "message.completed",
            observedAt: t0,
            summary: `Archived milestone ${String(seq)}`,
          },
        });
      }
      milestones.push({
        factHash: sha256Hex("hub_log_1051"),
        milestone: {
          milestoneId: "hub_log_1051",
          sessionId: "ses_hub_logs_1",
          sequence: 1051,
          kind: "session.closed",
          observedAt: t0,
          summary: "Session closed",
        },
      });

      const hubApi = hc<HubApi>(hub.baseUrl);
      const ingestRes = await hubApi.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-hub-logs",
            sentAt: t0,
            blobs: [
              {
                blobHash: secretHash,
                byteLength: secretBuf.byteLength,
                encoding: "base64",
                contentBase64: secretBuf.toString("base64"),
              },
            ],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_hub_logs_1"),
                session: {
                  sessionId: "ses_hub_logs_1",
                  nodeId: "node-hub-logs",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: { harness: "mcode", model: "acme/model" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/tmp/w",
                    effectiveCwd: "/tmp/w",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 2,
                  latestTurnId: "trn_hub_logs_2",
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t0,
                  closedAt: t0,
                },
              },
              {
                factHash: sha256Hex("ses_hub_logs_empty"),
                session: {
                  sessionId: "ses_hub_logs_empty",
                  nodeId: "node-hub-logs",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: { harness: "mcode", model: "acme/model" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/tmp/w",
                    effectiveCwd: "/tmp/w",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: false,
                  turnCount: 0,
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
              {
                factHash: sha256Hex("trn_custom_session"),
                session: {
                  sessionId: "trn_custom_session",
                  nodeId: "node-hub-logs",
                  lifecycle: "open",
                  summaryStatus: "created",
                  executionTarget: { harness: "mcode", model: "acme/model" },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "inherit",
                    requestedCwd: "/tmp/w",
                    effectiveCwd: "/tmp/w",
                    keepWorktree: false,
                    worktreeRetained: false,
                  },
                  archiveMode: "hub",
                  archiveHubUrl: hub.baseUrl,
                  nativeContextRecoverable: false,
                  turnCount: 0,
                  createdAt: t0,
                  updatedAt: t0,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex("trn_hub_logs_1"),
                turn: {
                  turnId: "trn_hub_logs_1",
                  sessionId: "ses_hub_logs_1",
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: { harness: "mcode", model: "acme/model" },
                  effortSelection: "harness_default",
                  promptText: "SECRET_PROMPT",
                  resultText: "SECRET_RESULT",
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
              {
                factHash: sha256Hex("trn_hub_logs_2"),
                turn: {
                  turnId: "trn_hub_logs_2",
                  sessionId: "ses_hub_logs_1",
                  turnSeq: 2,
                  status: "completed",
                  requestedTarget: { harness: "mcode", model: "acme/model" },
                  effortSelection: "harness_default",
                  replyDeliveryStatus: "no_reply_body",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t0,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: sha256Hex("ent_hub_logs_1"),
                entry: {
                  entryId: "ent_hub_logs_1",
                  sessionId: "ses_hub_logs_1",
                  sequence: 1,
                  turnId: "trn_hub_logs_1",
                  observedAt: t0,
                  source: "harness",
                  harness: "mcode",
                  kind: "assistant_message",
                  role: "final",
                  contentBlobHash: secretHash,
                  byteLength: secretBuf.byteLength,
                  completeness: "complete",
                },
              },
            ],
            toolCalls: [
              {
                factHash: sha256Hex("tc_hub_logs_1"),
                toolCall: {
                  toolCallId: "tc_hub_logs_1",
                  sessionId: "ses_hub_logs_1",
                  turnId: "trn_hub_logs_1",
                  toolName: "run_shell",
                  status: "completed",
                  completeness: "complete",
                  startedAt: t0,
                  endedAt: t0,
                },
              },
            ],
            milestones: [
              ...milestones,
              {
                factHash: sha256Hex("hub_log_trn_custom_ses"),
                milestone: {
                  milestoneId: "hub_log_trn_custom_ses",
                  sessionId: "trn_custom_session",
                  sequence: 1,
                  kind: "session.created",
                  observedAt: t0,
                  summary: "Custom trn_-prefixed session",
                },
              },
            ],
            usageLedger: [
              {
                factHash: sha256Hex("ldg_hub_logs_1"),
                entry: {
                  ledgerId: "ldg_hub_logs_1",
                  nodeId: "node-hub-logs",
                  sessionId: "ses_hub_logs_1",
                  turnId: "trn_hub_logs_1",
                  harness: "mcode",
                  observedAt: t0,
                  tokens: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
                },
              },
            ],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ingestRes.status, 200);

      // 1. Default session logs -> latest 50 ascending, includes session.closed (turnId undefined), 1 streamSuccess.
      const defaultRun = testRuntime({
        args: ["logs", "ses_hub_logs_1"],
        env,
      });
      assert.equal(await runCli(defaultRun.runtime), 0, defaultRun.stderr());
      assert.equal(defaultRun.stderr(), "");
      assert.equal(defaultRun.stdout().includes(secretBody), false);
      assert.equal(defaultRun.stdout().includes("SECRET_PROMPT"), false);
      assert.equal(defaultRun.stdout().includes("ldg_hub_logs_1"), false);
      assert.equal(defaultRun.stdout().includes("tc_hub_logs_1"), false);
      const defaultParsed = parseMilestoneJsonlOutput(defaultRun.stdout());
      assert.equal(defaultParsed.headerCount, 1);
      assert.equal(defaultParsed.streamSuccessCount, 1);
      assert.equal(defaultParsed.lastKind, "streamSuccess");
      assert.equal(defaultParsed.milestones.length, 50);
      assert.equal(defaultParsed.milestones[0]?.sequence, 1002);
      assert.equal(defaultParsed.milestones.at(-1)?.sequence, 1051);
      assert.equal(defaultParsed.milestones.at(-1)?.kind, "session.closed");
      assert.equal(defaultParsed.milestones.at(-1)?.turnId, undefined);

      // 2. --after-seq 0 without --tail streams all 1051 records across multiple batches without duplicates or truncation.
      const allRun = testRuntime({
        args: ["logs", "ses_hub_logs_1", "--after-seq", "0"],
        env,
      });
      assert.equal(await runCli(allRun.runtime), 0, allRun.stderr());
      const allParsed = parseMilestoneJsonlOutput(allRun.stdout());
      assert.equal(allParsed.streamSuccessCount, 1);
      assert.equal(allParsed.milestones.length, 1051);
      assert.equal(allParsed.milestones[0]?.kind, "session.created");
      assert.equal(allParsed.milestones[0]?.turnId, undefined);
      assert.equal(allParsed.milestones.at(-1)?.sequence, 1051);
      for (let i = 1; i < allParsed.milestones.length; i += 1) {
        assert.equal(
          allParsed.milestones[i]!.sequence,
          allParsed.milestones[i - 1]!.sequence + 1,
        );
      }

      // 3. Resume from last seq never replays boundary item.
      const resumeRun = testRuntime({
        args: ["logs", "ses_hub_logs_1", "--after-seq", "1048"],
        env,
      });
      assert.equal(await runCli(resumeRun.runtime), 0, resumeRun.stderr());
      const resumeParsed = parseMilestoneJsonlOutput(resumeRun.stdout());
      assert.deepStrictEqual(
        resumeParsed.milestones.map((m) => m.sequence),
        [1049, 1050, 1051],
      );

      // 4. Turn query strictly scopes to trn_hub_logs_1, applies afterSeq before tail.
      const turnTailRun = testRuntime({
        args: ["logs", "trn_hub_logs_1", "--after-seq", "500", "--tail", "4"],
        env,
      });
      assert.equal(await runCli(turnTailRun.runtime), 0, turnTailRun.stderr());
      const turnTailParsed = parseMilestoneJsonlOutput(turnTailRun.stdout());
      assert.deepStrictEqual(
        turnTailParsed.milestones.map((m) => m.sequence),
        [547, 548, 549, 550],
      );
      assert.equal(
        turnTailParsed.milestones.every((m) => m.turnId === "trn_hub_logs_1"),
        true,
      );

      // 5. Empty stream (existing session with 0 milestones or after-seq past end) -> 0 records + 1 streamSuccess.
      for (const emptyArgs of [
        ["logs", "ses_hub_logs_empty"],
        ["logs", "ses_hub_logs_1", "--after-seq", "999999"],
      ]) {
        const emptyRun = testRuntime({ args: emptyArgs, env });
        assert.equal(await runCli(emptyRun.runtime), 0, emptyRun.stderr());
        const emptyParsed = parseMilestoneJsonlOutput(emptyRun.stdout());
        assert.equal(emptyParsed.headerCount, 1);
        assert.equal(emptyParsed.milestones.length, 0);
        assert.equal(emptyParsed.streamSuccessCount, 1);
      }

      // 6. Prefix-hinted trn_ fallback onto /sessions/:id/milestones when /turns/:id/milestones returns 404 TURN_NOT_FOUND.
      const customTrnSessionRun = testRuntime({
        args: ["logs", "trn_custom_session"],
        env,
      });
      assert.equal(
        await runCli(customTrnSessionRun.runtime),
        0,
        customTrnSessionRun.stderr(),
      );
      const customTrnParsed = parseMilestoneJsonlOutput(
        customTrnSessionRun.stdout(),
      );
      assert.equal(customTrnParsed.milestones.length, 1);
      assert.equal(
        customTrnParsed.milestones[0]?.milestoneId,
        "hub_log_trn_custom_ses",
      );

      // 7. Unknown ID -> exit 1 notFound, no streamSuccess on stdout.
      const missingRun = testRuntime({
        args: ["logs", "ses_not_found_999"],
        env,
      });
      assert.equal(await runCli(missingRun.runtime), 1);
      assert.equal(missingRun.stdout().includes("streamSuccess"), false);
      const missingFail = parseStructuredFailure(missingRun.stderr());
      assert.equal(missingFail.variant, "notFound");
      assert.equal(missingFail.data.code, "NOT_FOUND");

      // 8. Text mode prints [seq=<n>] lines and appends zero JSON; empty text outputs "".
      const textRun = testRuntime({
        args: ["logs", "trn_hub_logs_1", "--tail", "2", "--output", "text"],
        env,
      });
      assert.equal(await runCli(textRun.runtime), 0, textRun.stderr());
      assert.equal(textRun.stderr(), "");
      assert.equal(textRun.stdout().includes("streamSuccess"), false);
      assert.equal(textRun.stdout().includes('"kind"'), false);
      assert.deepStrictEqual(textRun.stdout().trim().split(/\r?\n/u), [
        `[seq=549] ${t0} message.completed: Archived milestone 549`,
        `[seq=550] ${t0} message.completed: Archived milestone 550`,
      ]);

      const emptyTextRun = testRuntime({
        args: ["logs", "ses_hub_logs_empty", "--output", "text"],
        env,
      });
      assert.equal(
        await runCli(emptyTextRun.runtime),
        0,
        emptyTextRun.stderr(),
      );
      assert.equal(emptyTextRun.stdout(), "");
      assert.equal(emptyTextRun.stderr(), "");

      // 9. Mock server verifies strict 404 code gating (non-matching 404 code does NOT fall back)
      //    and mid-batch failure preserves written stdout records without emitting streamSuccess.
      const requestedPaths: string[] = [];
      let mockMode: "wrong_404_code" | "mid_batch_fail" = "wrong_404_code";
      const secretMockToken = "secret-mock-read-token-abc";
      const mockServer = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        requestedPaths.push(`${url.pathname}${url.search}`);
        if (mockMode === "wrong_404_code") {
          res.writeHead(404, {
            "content-type": "application/json",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(
            JSON.stringify({
              code: "OTHER_NOT_FOUND",
              message: "Route or other entity missing.",
            }),
          );
          return;
        }
        const afterSeqParam = url.searchParams.get("afterSeq");
        if (afterSeqParam === "0") {
          res.writeHead(200, {
            "content-type": "application/json",
            [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          });
          res.end(
            JSON.stringify({
              sessionId: "ses_partial",
              milestones: [
                {
                  milestoneId: "mil_p_1",
                  sessionId: "ses_partial",
                  sequence: 1,
                  kind: "session.created",
                  observedAt: t0,
                  summary: "Batch 1 item 1",
                },
                {
                  milestoneId: "mil_p_2",
                  sessionId: "ses_partial",
                  sequence: 2,
                  kind: "message.completed",
                  observedAt: t0,
                  summary: "Batch 1 item 2",
                },
              ],
              hasMore: true,
              nextAfterSeq: 2,
            }),
          );
          return;
        }
        res.writeHead(401, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
        });
        res.end(
          JSON.stringify({
            code: "UNAUTHORIZED",
            message: `Token expired for ${secretMockToken}`,
          }),
        );
      });
      await new Promise<void>((resolve) =>
        mockServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const mockAddr = mockServer.address();
        assert.ok(mockAddr !== null && typeof mockAddr !== "string");
        const mockEnv = {
          STAR_HUB_READ_URL: `http://127.0.0.1:${String(mockAddr.port)}`,
          STAR_HUB_READ_TOKEN: secretMockToken,
        };

        // Must NOT fall back when 404 code is not SESSION_NOT_FOUND / TURN_NOT_FOUND.
        const noFallbackSes = testRuntime({
          args: ["logs", "ses_wrong_code"],
          env: mockEnv,
        });
        assert.equal(await runCli(noFallbackSes.runtime), 1);
        assert.deepStrictEqual(requestedPaths, [
          "/api/v2/sessions/ses_wrong_code/milestones",
        ]);

        requestedPaths.length = 0;
        const noFallbackTrn = testRuntime({
          args: ["logs", "trn_wrong_code"],
          env: mockEnv,
        });
        assert.equal(await runCli(noFallbackTrn.runtime), 1);
        assert.deepStrictEqual(requestedPaths, [
          "/api/v2/turns/trn_wrong_code/milestones",
        ]);

        // Mid-batch failure preserves batch 1 records on stdout, omits streamSuccess, redacts token, exits 1.
        requestedPaths.length = 0;
        mockMode = "mid_batch_fail";
        const partialRun = testRuntime({
          args: ["logs", "ses_partial", "--after-seq", "0"],
          env: mockEnv,
        });
        assert.equal(await runCli(partialRun.runtime), 1);
        assert.equal(partialRun.stdout().includes("streamSuccess"), false);
        const partialParsed = parseMilestoneJsonlOutput(partialRun.stdout());
        assert.deepStrictEqual(
          partialParsed.milestones.map((m) => m.sequence),
          [1, 2],
        );
        assert.equal(partialParsed.streamSuccessCount, 0);
        assert.equal(partialRun.stderr().includes(secretMockToken), false);
        assert.match(partialRun.stderr(), /\[REDACTED\]/u);
        assert.equal(
          parseStructuredFailure(partialRun.stderr()).data.code,
          "UNAUTHORIZED",
        );
      } finally {
        await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      }
    },
  );

  void it(
    "renders BaseCommit and historical worktree ReclamationHistory without headCommit or dirty on session and turn queries",
    { timeout: 30_000 },
    async (t) => {
      const server = await startBuiltHubServer();
      t.after(() => server.stop());
      const sessionId = "ses_hub_reclaimed_1";
      const turnId = "trn_hub_reclaimed_1";
      const entryId = "ent_hub_reclaimed_1";
      const t0 = "2026-12-16T00:00:00.000Z";
      const t1 = "2026-12-16T00:05:00.000Z";
      const replyBytes = Buffer.from("Reclaimed session reply", "utf8");
      const replyHash = sha256Hex(replyBytes);

      const client = hc<HubApi>(server.baseUrl);
      const ingestRes = await client.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-reclaimed-hub",
            sentAt: t1,
            blobs: [
              {
                blobHash: replyHash,
                byteLength: replyBytes.byteLength,
                encoding: "base64",
                contentBase64: replyBytes.toString("base64"),
              },
            ],
            attachments: [],
            sessions: [
              {
                factHash: sha256Hex("ses_hub_reclaimed_1_v2"),
                session: {
                  sessionId,
                  nodeId: "node-reclaimed-hub",
                  lifecycle: "closed",
                  summaryStatus: "closed",
                  executionTarget: {
                    harness: "codex",
                    model: "gpt-5-codex",
                  },
                  effortSelection: "harness_default",
                  workspace: {
                    mode: "worktree",
                    requestedCwd: "/workspace/repo",
                    effectiveCwd: "/data/worktrees/repo/ses_hub_reclaimed_1",
                    worktreePath: "/data/worktrees/repo/ses_hub_reclaimed_1",
                    baseCommit: "1111aaaa",
                    keepWorktree: false,
                    worktreeRetained: false,
                    reclamation: {
                      reclaimedAt: t1,
                      commitHash: "9999ffff",
                      preservedGitRef: "refs/heads/feature/saved-work",
                    },
                  },
                  archiveMode: "hub",
                  archiveHubUrl: server.baseUrl,
                  nativeContextRecoverable: true,
                  turnCount: 1,
                  latestTurnId: turnId,
                  latestTurnStatus: "completed",
                  createdAt: t0,
                  updatedAt: t1,
                  closedAt: t1,
                },
              },
            ],
            turns: [
              {
                factHash: sha256Hex(turnId),
                turn: {
                  turnId,
                  sessionId,
                  turnSeq: 1,
                  status: "completed",
                  requestedTarget: {
                    harness: "codex",
                    model: "gpt-5-codex",
                  },
                  effortSelection: "harness_default",
                  promptText: "Run task",
                  resultText: "Reclaimed session reply",
                  replyDeliveryStatus: "delivered",
                  hasTranscriptGap: false,
                  startedAt: t0,
                  endedAt: t1,
                },
              },
            ],
            transcriptEntries: [
              {
                factHash: sha256Hex(entryId),
                entry: {
                  entryId,
                  sessionId,
                  sequence: 1,
                  turnId,
                  observedAt: t1,
                  source: "harness",
                  harness: "codex",
                  kind: "assistant_message",
                  role: "final",
                  contentBlobHash: replyHash,
                  byteLength: replyBytes.byteLength,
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
        { headers: { authorization: `Bearer ${server.ingestToken}` } },
      );
      assert.equal(ingestRes.status, 200);

      const hubEnv = {
        STAR_HUB_READ_URL: server.baseUrl,
        STAR_HUB_READ_TOKEN: server.readToken,
      };

      const sessionJsonRun = testRuntime({
        args: ["session", sessionId],
        env: hubEnv,
      });
      assert.equal(await runCli(sessionJsonRun.runtime), 0);
      const sessionJson = parseStructuredData<HubSessionDetailResponse>(
        sessionJsonRun.stdout(),
      );
      assert.equal(sessionJson.session.workspace.baseCommit, "1111aaaa");
      assert.equal(sessionJson.session.workspace.worktreeRetained, false);
      assert.deepStrictEqual(sessionJson.session.workspace.reclamation, {
        reclaimedAt: t1,
        commitHash: "9999ffff",
        preservedGitRef: "refs/heads/feature/saved-work",
      });
      assert.equal("headCommit" in sessionJson.session.workspace, false);
      assert.equal("dirty" in sessionJson.session.workspace, false);

      const sessionTextRun = testRuntime({
        args: ["session", sessionId, "--output", "text"],
        env: hubEnv,
      });
      assert.equal(await runCli(sessionTextRun.runtime), 0);
      assert.match(sessionTextRun.stdout(), /BaseCommit: 1111aaaa/u);
      assert.match(
        sessionTextRun.stdout(),
        /ReclamationHistory \(historical worktree reclamation evidence, not live Git state\): reclaimedAt=2026-12-16T00:05:00\.000Z commitHash=9999ffff preservedGitRef=refs\/heads\/feature\/saved-work/u,
      );
      assert.equal(sessionTextRun.stdout().includes("headCommit"), false);
      assert.equal(sessionTextRun.stdout().includes("Dirty:"), false);

      const turnTextRun = testRuntime({
        args: ["turn", turnId, "--output", "text"],
        env: hubEnv,
      });
      assert.equal(await runCli(turnTextRun.runtime), 0);
      assert.match(turnTextRun.stdout(), /BaseCommit: 1111aaaa/u);
      assert.match(
        turnTextRun.stdout(),
        /ReclamationHistory \(historical worktree reclamation evidence, not live Git state\):/u,
      );
    },
  );

  void it(
    "paginates archived turns via star-hub turns (>50 turns) with offline source node, supports turn detail drill-down, and handles empty/unknown/invalid-cursor/interrupted/failed cases",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const api = hc<HubApi>(hub.baseUrl);
      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };
      const secretBody = "HUB_SECRET_TURN_BODY_08_".repeat(8);
      const target = { harness: "codex", model: "gpt-5-codex" };
      const ws = {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };

      const emptySession = {
        sessionId: "ses_hub_turns_empty",
        nodeId: "node-offline-turns",
        lifecycle: "open" as const,
        summaryStatus: "created" as const,
        executionTarget: target,
        effortSelection: "harness_default" as const,
        workspace: ws,
        archiveMode: "hub" as const,
        archiveHubUrl: hub.baseUrl,
        nativeContextRecoverable: true,
        turnCount: 0,
        createdAt: "2026-12-16T00:00:00.000Z",
        updatedAt: "2026-12-16T00:00:00.000Z",
      };

      const longSession = {
        sessionId: "ses_hub_turns_long",
        nodeId: "node-offline-turns",
        lifecycle: "closed" as const,
        summaryStatus: "closed" as const,
        executionTarget: target,
        effortSelection: "harness_default" as const,
        workspace: ws,
        archiveMode: "hub" as const,
        archiveHubUrl: hub.baseUrl,
        nativeContextRecoverable: true,
        turnCount: 55,
        latestTurnId: "trn_hub_long_55",
        latestTurnStatus: "completed" as const,
        createdAt: "2026-12-16T00:01:00.000Z",
        updatedAt: "2026-12-16T01:00:00.000Z",
        closedAt: "2026-12-16T01:00:00.000Z",
      };

      const otherSession = {
        sessionId: "ses_hub_turns_other",
        nodeId: "node-offline-turns",
        lifecycle: "open" as const,
        summaryStatus: "idle" as const,
        executionTarget: target,
        effortSelection: "harness_default" as const,
        workspace: ws,
        archiveMode: "hub" as const,
        archiveHubUrl: hub.baseUrl,
        nativeContextRecoverable: true,
        turnCount: 2,
        latestTurnId: "trn_hub_other_2",
        latestTurnStatus: "completed" as const,
        createdAt: "2026-12-16T00:02:00.000Z",
        updatedAt: "2026-12-16T00:05:00.000Z",
      };

      const hash = (val: unknown) =>
        createHash("sha256").update(JSON.stringify(val)).digest("hex");

      const longTurns = Array.from({ length: 55 }, (_, i) => {
        const seq = i + 1;
        const isInterrupted = seq === 12;
        const isFailed = seq === 13;
        const status = isInterrupted
          ? ("interrupted" as const)
          : isFailed
            ? ("failed" as const)
            : ("completed" as const);
        const turn = {
          turnId: `trn_hub_long_${String(seq)}`,
          sessionId: longSession.sessionId,
          turnSeq: seq,
          status,
          requestedTarget: target,
          effortSelection: "harness_default" as const,
          ...(seq === 30
            ? {
                observedTarget: {
                  provider: "openai",
                  model: "gpt-5-codex-mini",
                  effort: "low",
                },
                targetDivergence: {
                  requested: target,
                  observed: {
                    provider: "openai",
                    model: "gpt-5-codex-mini",
                    effort: "low",
                  },
                  reason: "fallback_model",
                },
              }
            : {}),
          promptText: `Hub prompt ${String(seq)} ${secretBody}`,
          ...(isInterrupted
            ? {}
            : isFailed
              ? { resultText: `Hub partial ${String(seq)} ${secretBody}` }
              : { resultText: `Hub reply ${String(seq)} ${secretBody}` }),
          ...(isInterrupted
            ? { error: { code: "interrupted" as const, message: "Cancelled" } }
            : isFailed
              ? {
                  error: {
                    code: "harness_error" as const,
                    message: "Adapter failed mid-stream",
                  },
                }
              : {}),
          replyDeliveryStatus:
            isInterrupted || isFailed
              ? ("unknown" as const)
              : ("delivered" as const),
          hasTranscriptGap: isInterrupted || isFailed,
          startedAt: new Date(Date.UTC(2026, 11, 16, 0, 1, seq)).toISOString(),
          endedAt: new Date(
            Date.UTC(2026, 11, 16, 0, 1, seq, 500),
          ).toISOString(),
        };
        return { factHash: hash(turn), turn };
      });

      const otherTurns = [1, 2].map((seq) => {
        const turn = {
          turnId: `trn_hub_other_${String(seq)}`,
          sessionId: otherSession.sessionId,
          turnSeq: seq,
          status: "completed" as const,
          requestedTarget: target,
          effortSelection: "harness_default" as const,
          promptText: `Other ${String(seq)}`,
          resultText: `Other reply ${String(seq)}`,
          replyDeliveryStatus: "delivered" as const,
          hasTranscriptGap: false,
          startedAt: new Date(Date.UTC(2026, 11, 16, 0, 2, seq)).toISOString(),
          endedAt: new Date(
            Date.UTC(2026, 11, 16, 0, 2, seq, 500),
          ).toISOString(),
        };
        return { factHash: hash(turn), turn };
      });

      const ingest = await api.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-offline-turns",
            sentAt: "2026-12-16T01:00:00.000Z",
            blobs: [],
            attachments: [],
            sessions: [emptySession, longSession, otherSession].map((s) => ({
              factHash: hash(s),
              session: s,
            })),
            turns: [...longTurns, ...otherTurns],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(ingest.status, 200);

      // Help & v7 schema checks.
      const helpRun = testRuntime({ args: ["turns", "--help"] });
      assert.equal(await runCli(helpRun.runtime), 0);
      assert.match(helpRun.stdout(), /--limit <n>/u);
      assert.match(helpRun.stdout(), /--cursor <nextCursor>/u);

      const schemaRun = testRuntime({ args: ["turns", "--schema"] });
      assert.equal(await runCli(schemaRun.runtime), 0);
      const schemaDoc = JSON.parse(schemaRun.stdout()) as {
        readonly schemaVersion: string;
        readonly outputs: {
          readonly default: string;
          readonly modes: Record<string, unknown>;
        };
      };
      assert.equal(schemaDoc.schemaVersion, "7");
      assert.equal(schemaDoc.outputs.default, "structured");
      assert.deepStrictEqual(Object.keys(schemaDoc.outputs.modes).toSorted(), [
        "structured",
        "text",
      ]);

      // Usage failures (exit 2), even under --output text.
      for (const badArgs of [
        ["turns", "ses_hub_turns_long", "--limit", "0"],
        ["turns", "ses_hub_turns_long", "--limit", "-1"],
        ["turns", "ses_hub_turns_long", "--limit", "abc"],
        ["turns", "ses_hub_turns_long", "--limit", "0", "--output", "text"],
        ["turns", "ses_hub_turns_long", "--cursor", ""],
      ]) {
        const badRun = testRuntime({ args: badArgs, env });
        assert.equal(
          await runCli(badRun.runtime),
          2,
          `Expected exit 2 for ${JSON.stringify(badArgs)}`,
        );
        assert.equal(badRun.stdout(), "");
      }

      // Unknown session -> notFound (exit 1) even with invalid cursor.
      const missingRun = testRuntime({
        args: ["turns", "ses_does_not_exist", "--cursor", "bad-cursor"],
        env,
      });
      assert.equal(await runCli(missingRun.runtime), 1);
      assert.equal(missingRun.stdout(), "");
      const missingErr = parseStructuredFailure(missingRun.stderr());
      assert.equal(missingErr.variant, "notFound");
      assert.equal(missingErr.data.code, "NOT_FOUND");

      // Known empty session -> empty list without nextCursor.
      const emptyRun = testRuntime({
        args: ["turns", emptySession.sessionId],
        env,
      });
      assert.equal(await runCli(emptyRun.runtime), 0);
      assert.deepStrictEqual(
        turnsPageResponseSchema.parse(parseStructuredData(emptyRun.stdout())),
        { sessionId: emptySession.sessionId, items: [] },
      );

      const emptyTextRun = testRuntime({
        args: ["turns", emptySession.sessionId, "--output", "text"],
        env,
      });
      assert.equal(await runCli(emptyTextRun.runtime), 0);
      assert.equal(emptyTextRun.stdout().includes("NextCursor:"), false);

      // Default page (50) on 55-turn closed session: no secret body leaks, finds turn 30.
      const p1Run = testRuntime({
        args: ["turns", longSession.sessionId],
        env,
      });
      assert.equal(await runCli(p1Run.runtime), 0);
      assert.equal(p1Run.stdout().includes(secretBody), false);
      const p1 = turnsPageResponseSchema.parse(
        parseStructuredData(p1Run.stdout()),
      );
      assert.equal(p1.sessionId, longSession.sessionId);
      assert.equal(p1.items.length, 50);
      assert.ok(p1.nextCursor !== undefined);
      assert.deepStrictEqual(
        p1.items.map((item) => item.turnSeq),
        Array.from({ length: 50 }, (_, idx) => idx + 1),
      );
      assert.equal(
        p1.items.some((item) => item.sessionId !== longSession.sessionId),
        false,
      );

      const t12 = p1.items.find((item) => item.turnSeq === 12)!;
      assert.equal(t12.status, "interrupted");
      assert.equal(t12.hasPromptText, true);
      assert.equal(t12.hasResultText, false);
      assert.equal(t12.error?.code, "interrupted");

      const t13 = p1.items.find((item) => item.turnSeq === 13)!;
      assert.equal(t13.status, "failed");
      assert.equal(t13.hasPromptText, true);
      assert.equal(t13.hasResultText, true);
      assert.equal(t13.error?.code, "harness_error");

      // Pick turn 30 ID and inspect via `star-hub turn <turnId>` even with turns 31..55 present & offline source node.
      const t30 = p1.items.find((item) => item.turnSeq === 30)!;
      assert.equal(t30.turnId, "trn_hub_long_30");
      assert.equal(t30.targetDivergence?.reason, "fallback_model");

      const turn30DetailRun = testRuntime({
        args: ["turn", t30.turnId],
        env,
      });
      assert.equal(await runCli(turn30DetailRun.runtime), 0);
      const turn30Detail = parseStructuredData<HubTurnDetailResponse>(
        turn30DetailRun.stdout(),
      );
      assert.equal(turn30Detail.turn.turnId, "trn_hub_long_30");
      assert.equal(turn30Detail.turn.turnSeq, 30);
      assert.equal(turn30Detail.turn.promptText, `Hub prompt 30 ${secretBody}`);
      assert.equal(turn30Detail.turn.resultText, `Hub reply 30 ${secretBody}`);

      const turn30TextRun = testRuntime({
        args: ["turn", t30.turnId, "--output", "text"],
        env,
      });
      assert.equal(await runCli(turn30TextRun.runtime), 0);
      assert.ok(
        turn30TextRun.stdout().includes(`Prompt: Hub prompt 30 ${secretBody}`),
      );
      assert.ok(
        turn30TextRun.stdout().includes(`Result: Hub reply 30 ${secretBody}`),
      );

      // Interrupted turn detail preserves error without fabricating resultText.
      const turn12DetailRun = testRuntime({
        args: ["turn", t12.turnId],
        env,
      });
      assert.equal(await runCli(turn12DetailRun.runtime), 0);
      const turn12Detail = parseStructuredData<HubTurnDetailResponse>(
        turn12DetailRun.stdout(),
      );
      assert.equal(turn12Detail.turn.status, "interrupted");
      assert.equal(turn12Detail.turn.resultText, undefined);
      assert.equal(turn12Detail.turn.error?.code, "interrupted");

      // Page 2 with cursor returns turns 51..55 without nextCursor.
      const p2Run = testRuntime({
        args: ["turns", longSession.sessionId, "--cursor", p1.nextCursor],
        env,
      });
      assert.equal(await runCli(p2Run.runtime), 0);
      const p2 = turnsPageResponseSchema.parse(
        parseStructuredData(p2Run.stdout()),
      );
      assert.deepStrictEqual(
        p2.items.map((item) => item.turnSeq),
        [51, 52, 53, 54, 55],
      );
      assert.equal(p2.nextCursor, undefined);

      // Text output shows turnSeq, turnId, status, timestamps, divergence/error summaries, and NextCursor.
      const textP1 = testRuntime({
        args: ["turns", longSession.sessionId, "--output", "text"],
        env,
      });
      assert.equal(await runCli(textP1.runtime), 0);
      assert.match(
        textP1.stdout(),
        /#12\s+trn_hub_long_12.*status=interrupted.*error=interrupted:/u,
      );
      assert.match(
        textP1.stdout(),
        /#13\s+trn_hub_long_13.*status=failed.*error=harness_error:/u,
      );
      assert.match(
        textP1.stdout(),
        /#30\s+trn_hub_long_30.*divergence=fallback_model:/u,
      );
      const p1LastLine = textP1.stdout().trim().split(/\r?\n/u).at(-1) ?? "";
      assert.match(p1LastLine, /^NextCursor: \S+$/u);

      const textP2 = testRuntime({
        args: [
          "turns",
          longSession.sessionId,
          "--cursor",
          p1.nextCursor,
          "--output",
          "text",
        ],
        env,
      });
      assert.equal(await runCli(textP2.runtime), 0);
      assert.equal(textP2.stdout().includes("NextCursor:"), false);

      // Cross-session cursor, malformed cursor, limit 1001, and STAR_MANAGED.
      const crossRun = testRuntime({
        args: ["turns", otherSession.sessionId, "--cursor", p1.nextCursor],
        env,
      });
      assert.equal(await runCli(crossRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(crossRun.stderr()).data.code,
        "BAD_REQUEST",
      );

      const badCursorRun = testRuntime({
        args: ["turns", longSession.sessionId, "--cursor", "invalid"],
        env,
      });
      assert.equal(await runCli(badCursorRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(badCursorRun.stderr()).data.code,
        "BAD_REQUEST",
      );

      const overLimitRun = testRuntime({
        args: ["turns", longSession.sessionId, "--limit", "1001"],
        env,
      });
      assert.equal(await runCli(overLimitRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(overLimitRun.stderr()).data.code,
        "BAD_REQUEST",
      );
      assert.match(overLimitRun.stderr(), /1000/u);

      const managedRun = testRuntime({
        args: ["turns", longSession.sessionId],
        env: { ...env, STAR_MANAGED: "1" },
      });
      assert.equal(await runCli(managedRun.runtime), 1);
      assert.equal(
        parseStructuredFailure(managedRun.stderr()).data.code,
        "MANAGED_RECURSION_FORBIDDEN",
      );
    },
  );

  void it(
    "keeps star-hub session/turn details bounded across long growing sessions, isolates historical turns from latest-turn state, handles empty sessions, and supports full offline-node drill-down",
    { timeout: 30_000 },
    async (t) => {
      const hub = await startBuiltHubServer();
      t.after(async () => {
        await hub.stop();
      });

      const api = hc<HubApi>(hub.baseUrl);
      const env = {
        STAR_HUB_READ_URL: hub.baseUrl,
        STAR_HUB_READ_TOKEN: hub.readToken,
      };
      const t0 = "2026-12-16T03:00:00.000Z";
      const t1 = "2026-12-16T03:10:00.000Z";
      const target = { harness: "codex", model: "gpt-5.4" };
      const ws = {
        mode: "inherit" as const,
        requestedCwd: "/repo",
        effectiveCwd: "/repo",
        keepWorktree: false,
        worktreeRetained: false,
      };

      // 1. Known empty session.
      const emptySes = {
        sessionId: "ses_cli_empty",
        nodeId: "node-offline-1",
        lifecycle: "open" as const,
        summaryStatus: "created" as const,
        executionTarget: target,
        effortSelection: "harness_default" as const,
        workspace: ws,
        archiveMode: "hub" as const,
        nativeContextRecoverable: true,
        turnCount: 0,
        createdAt: t0,
        updatedAt: t0,
      };
      const emptyMil = {
        milestoneId: "mil_cli_empty_created",
        sessionId: "ses_cli_empty",
        sequence: 1,
        kind: "session.created" as const,
        observedAt: t0,
        summary: "Session created",
      };
      const emptyIngest = await api.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-offline-1",
            sentAt: t0,
            blobs: [],
            attachments: [],
            sessions: [
              { factHash: canonicalSha256(emptySes), session: emptySes },
            ],
            turns: [],
            transcriptEntries: [],
            toolCalls: [],
            milestones: [
              { factHash: canonicalSha256(emptyMil), milestone: emptyMil },
            ],
            usageLedger: [],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(emptyIngest.status, 200);

      const emptySesCli = testRuntime({
        args: ["session", "ses_cli_empty"],
        env,
      });
      assert.equal(await runCli(emptySesCli.runtime), 0);
      const emptySesData = hubSessionDetailResponseSchema.parse(
        parseStructuredData(emptySesCli.stdout()),
      );
      assert.equal(emptySesData.turnsCount, 0);
      assert.equal(emptySesData.latestTurn, undefined);
      assert.equal(emptySesData.milestonesCount, 1);

      const emptySesText = testRuntime({
        args: ["session", "ses_cli_empty", "--output", "text"],
        env,
      });
      assert.equal(await runCli(emptySesText.runtime), 0);
      assert.match(emptySesText.stdout(), /turns=0/u);
      assert.match(emptySesText.stdout(), /LatestTurn: none/u);
      assert.match(emptySesText.stdout(), /milestones=1/u);

      // 2. Long session starting with Turn 1, then growing by 55 turns + tool calls + large transcript entries.
      const turn1Prompt = "HISTORICAL_TURN_1_PROMPT";
      const turn1Reply = "HISTORICAL_TURN_1_REPLY";
      const turn1PromptBuf = Buffer.from(turn1Prompt, "utf8");
      const turn1ReplyBuf = Buffer.from(turn1Reply, "utf8");
      const tc1InBuf = Buffer.from('{"path":"src/index.ts"}', "utf8");
      const tc1OutBuf = Buffer.from("export const ok = true;", "utf8");
      const sesV1 = {
        sessionId: "ses_cli_long",
        nodeId: "node-offline-1",
        lifecycle: "open" as const,
        summaryStatus: "idle" as const,
        executionTarget: target,
        effortSelection: "harness_default" as const,
        workspace: ws,
        archiveMode: "hub" as const,
        nativeContextRecoverable: true,
        turnCount: 1,
        latestTurnId: "trn_cli_001",
        latestTurnStatus: "completed" as const,
        createdAt: t0,
        updatedAt: t0,
      };
      const turn1 = {
        turnId: "trn_cli_001",
        sessionId: "ses_cli_long",
        turnSeq: 1,
        status: "completed" as const,
        requestedTarget: target,
        effortSelection: "harness_default" as const,
        promptText: turn1Prompt,
        resultText: turn1Reply,
        replyDeliveryStatus: "delivered" as const,
        hasTranscriptGap: false,
        startedAt: t0,
        endedAt: t0,
      };
      const ent1In = {
        entryId: "ent_cli_tc1_in",
        sessionId: "ses_cli_long",
        sequence: 1,
        turnId: "trn_cli_001",
        observedAt: t0,
        source: "harness" as const,
        harness: "codex",
        kind: "tool_call" as const,
        toolCallId: "tc_cli_1",
        role: "standalone" as const,
        contentBlobHash: sha256Hex(tc1InBuf),
        byteLength: tc1InBuf.byteLength,
        completeness: "complete" as const,
      };
      const ent1Out = {
        entryId: "ent_cli_tc1_out",
        sessionId: "ses_cli_long",
        sequence: 2,
        turnId: "trn_cli_001",
        observedAt: t0,
        source: "harness" as const,
        harness: "codex",
        kind: "native_other" as const,
        toolCallId: "tc_cli_1",
        role: "standalone" as const,
        contentBlobHash: sha256Hex(tc1OutBuf),
        byteLength: tc1OutBuf.byteLength,
        completeness: "complete" as const,
      };
      const tc1 = {
        toolCallId: "tc_cli_1",
        sessionId: "ses_cli_long",
        turnId: "trn_cli_001",
        toolName: "read_file",
        status: "completed" as const,
        startedAt: t0,
        endedAt: t0,
        durationMs: 3,
        inputEntryId: "ent_cli_tc1_in",
        outputEntryId: "ent_cli_tc1_out",
        completeness: "complete" as const,
      };
      const milSesStart = {
        milestoneId: "mil_cli_ses_created",
        sessionId: "ses_cli_long",
        sequence: 1,
        kind: "session.created" as const,
        observedAt: t0,
        summary: "Long CLI session created",
      };
      const milT1 = {
        milestoneId: "mil_cli_t1",
        sessionId: "ses_cli_long",
        sequence: 2,
        turnId: "trn_cli_001",
        kind: "turn.status_changed" as const,
        turnStatus: "completed" as const,
        observedAt: t0,
        summary: "Turn 1 done",
      };
      const ldg1 = {
        ledgerId: "ldg_cli_1",
        nodeId: "node-offline-1",
        sessionId: "ses_cli_long",
        turnId: "trn_cli_001",
        harness: "codex",
        observedAt: t0,
        tokens: { totalTokens: 88 },
      };

      const seedT1 = await api.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-offline-1",
            sentAt: t0,
            blobs: [
              {
                blobHash: sha256Hex(turn1PromptBuf),
                byteLength: turn1PromptBuf.byteLength,
                encoding: "base64",
                contentBase64: turn1PromptBuf.toString("base64"),
              },
              {
                blobHash: sha256Hex(turn1ReplyBuf),
                byteLength: turn1ReplyBuf.byteLength,
                encoding: "base64",
                contentBase64: turn1ReplyBuf.toString("base64"),
              },
              {
                blobHash: sha256Hex(tc1InBuf),
                byteLength: tc1InBuf.byteLength,
                encoding: "base64",
                contentBase64: tc1InBuf.toString("base64"),
              },
              {
                blobHash: sha256Hex(tc1OutBuf),
                byteLength: tc1OutBuf.byteLength,
                encoding: "base64",
                contentBase64: tc1OutBuf.toString("base64"),
              },
            ],
            attachments: [],
            sessions: [{ factHash: canonicalSha256(sesV1), session: sesV1 }],
            turns: [{ factHash: canonicalSha256(turn1), turn: turn1 }],
            transcriptEntries: [
              { factHash: canonicalSha256(ent1In), entry: ent1In },
              { factHash: canonicalSha256(ent1Out), entry: ent1Out },
            ],
            toolCalls: [{ factHash: canonicalSha256(tc1), toolCall: tc1 }],
            milestones: [
              {
                factHash: canonicalSha256(milSesStart),
                milestone: milSesStart,
              },
              { factHash: canonicalSha256(milT1), milestone: milT1 },
            ],
            usageLedger: [{ factHash: canonicalSha256(ldg1), entry: ldg1 }],
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(seedT1.status, 200);

      const initialSesCli = testRuntime({
        args: ["session", "ses_cli_long"],
        env,
      });
      assert.equal(await runCli(initialSesCli.runtime), 0);
      const initialTurn1Cli = testRuntime({
        args: ["turn", "trn_cli_001"],
        env,
      });
      assert.equal(await runCli(initialTurn1Cli.runtime), 0);

      // Append 55 turns + large transcript bodies + tool calls + ledger + session-level closing milestone.
      const largeFiller = "HUGE_UNRELATED_TRANSCRIPT_TEXT_".repeat(120);
      const largeFillerBuf = Buffer.from(largeFiller, "utf8");
      const largeFillerHash = sha256Hex(largeFillerBuf);
      const blobs = new Map<string, Buffer>([
        [largeFillerHash, largeFillerBuf],
      ]);
      const extraTurns: NonNullable<TestBatchInput["turns"]>[number][] = [];
      const extraEntries: NonNullable<
        TestBatchInput["transcriptEntries"]
      >[number][] = [];
      const extraTools: NonNullable<TestBatchInput["toolCalls"]>[number][] = [];
      const extraMilestones: NonNullable<
        TestBatchInput["milestones"]
      >[number][] = [];
      const extraLedger: NonNullable<TestBatchInput["usageLedger"]>[number][] =
        [];
      let txSeq = 3;
      let milSeq = 3;

      for (let i = 2; i <= 56; i += 1) {
        const turnId = `trn_cli_${String(i).padStart(3, "0")}`;
        const isFinal = i === 56;
        const promptText = isFinal
          ? `FINAL_TURN_PROMPT_LEAK_GUARD_${largeFiller}`
          : `TURN_${String(i)}_PROMPT_${largeFiller}`;
        const resultText = `TURN_${String(i)}_REPLY_${largeFiller}`;
        const pBuf = Buffer.from(promptText, "utf8");
        blobs.set(sha256Hex(pBuf), pBuf);
        if (!isFinal) {
          const rBuf = Buffer.from(resultText, "utf8");
          blobs.set(sha256Hex(rBuf), rBuf);
        }
        const turnObj = {
          turnId,
          sessionId: "ses_cli_long",
          turnSeq: i,
          status: isFinal ? ("failed" as const) : ("completed" as const),
          requestedTarget: target,
          effortSelection: "harness_default" as const,
          promptText,
          ...(isFinal ? {} : { resultText }),
          ...(isFinal
            ? {
                error: {
                  code: "harness_error" as const,
                  message: "FINAL_TURN_ERROR_LEAK_GUARD",
                },
              }
            : {}),
          replyDeliveryStatus: isFinal
            ? ("unknown" as const)
            : ("delivered" as const),
          hasTranscriptGap: isFinal,
          startedAt: t1,
          endedAt: t1,
        };
        extraTurns.push({ factHash: canonicalSha256(turnObj), turn: turnObj });

        const entObj = {
          entryId: `ent_cli_${String(txSeq)}`,
          sessionId: "ses_cli_long",
          sequence: txSeq++,
          turnId,
          observedAt: t1,
          source: "harness" as const,
          harness: "codex",
          kind: "assistant_message" as const,
          role: "final" as const,
          contentBlobHash: largeFillerHash,
          byteLength: largeFillerBuf.byteLength,
          completeness: "complete" as const,
        };
        extraEntries.push({
          factHash: canonicalSha256(entObj),
          entry: entObj,
        });

        const tcObj = {
          toolCallId: `tc_cli_${String(i)}`,
          sessionId: "ses_cli_long",
          turnId,
          toolName: "shell",
          status: "completed" as const,
          startedAt: t1,
          endedAt: t1,
          durationMs: 2,
          completeness: "complete" as const,
        };
        extraTools.push({ factHash: canonicalSha256(tcObj), toolCall: tcObj });

        const milObj = {
          milestoneId: `mil_cli_${String(i)}`,
          sessionId: "ses_cli_long",
          sequence: milSeq++,
          turnId,
          kind: "turn.status_changed" as const,
          turnStatus: isFinal ? ("failed" as const) : ("completed" as const),
          observedAt: t1,
          summary: `Turn ${String(i)} settled`,
        };
        extraMilestones.push({
          factHash: canonicalSha256(milObj),
          milestone: milObj,
        });

        const ldgObj = {
          ledgerId: `ldg_cli_${String(i)}`,
          nodeId: "node-offline-1",
          sessionId: "ses_cli_long",
          turnId,
          harness: "codex",
          observedAt: t1,
          tokens: { totalTokens: 100 + i },
        };
        extraLedger.push({
          factHash: canonicalSha256(ldgObj),
          entry: ldgObj,
        });
      }

      const milSesEnd = {
        milestoneId: "mil_cli_ses_closed",
        sessionId: "ses_cli_long",
        sequence: milSeq++,
        kind: "session.closed" as const,
        observedAt: t1,
        summary: "Long CLI session closed",
      };
      extraMilestones.push({
        factHash: canonicalSha256(milSesEnd),
        milestone: milSesEnd,
      });
      const sesClosed = {
        ...sesV1,
        lifecycle: "closed" as const,
        summaryStatus: "closed" as const,
        nativeContextRecoverable: false,
        turnCount: 56,
        latestTurnId: "trn_cli_056",
        latestTurnStatus: "failed" as const,
        updatedAt: t1,
        closedAt: t1,
      };
      const appendRes = await api.api.v2.ingest.batch.$post(
        {
          json: buildTestBatch({
            nodeId: "node-offline-1",
            sentAt: t1,
            blobs: [...blobs.entries()].map(([blobHash, buf]) => ({
              blobHash,
              byteLength: buf.byteLength,
              encoding: "base64" as const,
              contentBase64: buf.toString("base64"),
            })),
            attachments: [],
            sessions: [
              { factHash: canonicalSha256(sesClosed), session: sesClosed },
            ],
            turns: extraTurns,
            transcriptEntries: extraEntries,
            toolCalls: extraTools,
            milestones: extraMilestones,
            usageLedger: extraLedger,
            quotaSnapshots: [],
          }),
        },
        { headers: { authorization: `Bearer ${hub.ingestToken}` } },
      );
      assert.equal(appendRes.status, 200);

      // 3. Check star-hub session & turn 1 sizes remain bounded and free of unrelated history / final-turn bleed.
      const finalSesCli = testRuntime({
        args: ["session", "ses_cli_long"],
        env,
      });
      assert.equal(await runCli(finalSesCli.runtime), 0);
      assert.equal(
        finalSesCli.stdout().includes("HUGE_UNRELATED_TRANSCRIPT_TEXT_"),
        false,
      );
      assert.equal(
        finalSesCli.stdout().includes("FINAL_TURN_PROMPT_LEAK_GUARD"),
        false,
      );
      assert.equal(finalSesCli.stdout().includes(turn1Prompt), false);
      assert.equal(finalSesCli.stdout().includes(turn1Reply), false);
      assert.ok(
        Math.abs(
          Buffer.byteLength(finalSesCli.stdout(), "utf8") -
            Buffer.byteLength(initialSesCli.stdout(), "utf8"),
        ) < 512,
      );
      const finalSesData = hubSessionDetailResponseSchema.parse(
        parseStructuredData(finalSesCli.stdout()),
      );
      assert.equal(finalSesData.turnsCount, 56);
      assert.equal(finalSesData.latestTurn?.turnId, "trn_cli_056");
      assert.equal(finalSesData.latestTurn?.status, "failed");
      assert.equal(finalSesData.toolCallsCount, 56);
      assert.equal(finalSesData.transcriptEntriesCount, 57);
      assert.equal(finalSesData.milestonesCount, 58);
      assert.equal(finalSesData.usageLedgerCount, 56);

      const finalTurn1Cli = testRuntime({
        args: ["turn", "trn_cli_001"],
        env,
      });
      assert.equal(await runCli(finalTurn1Cli.runtime), 0);
      assert.equal(
        finalTurn1Cli.stdout().includes("HUGE_UNRELATED_TRANSCRIPT_TEXT_"),
        false,
      );
      assert.equal(
        finalTurn1Cli.stdout().includes("FINAL_TURN_PROMPT_LEAK_GUARD"),
        false,
      );
      assert.equal(
        finalTurn1Cli.stdout().includes("FINAL_TURN_ERROR_LEAK_GUARD"),
        false,
      );
      assert.equal(finalTurn1Cli.stdout().includes("trn_cli_056"), false);
      assert.equal(finalTurn1Cli.stdout().includes("summaryStatus"), false);
      assert.equal(finalTurn1Cli.stdout().includes("latestTurn"), false);
      assert.ok(
        Math.abs(
          Buffer.byteLength(finalTurn1Cli.stdout(), "utf8") -
            Buffer.byteLength(initialTurn1Cli.stdout(), "utf8"),
        ) < 64,
      );
      const finalTurn1Data = hubTurnDetailResponseSchema.parse(
        parseStructuredData(finalTurn1Cli.stdout()),
      );
      assert.equal(finalTurn1Data.turn.promptText, turn1Prompt);
      assert.equal(finalTurn1Data.turn.resultText, turn1Reply);
      assert.equal(finalTurn1Data.turn.status, "completed");

      const finalTurn1Text = testRuntime({
        args: ["turn", "trn_cli_001", "--output", "text"],
        env,
      });
      assert.equal(await runCli(finalTurn1Text.runtime), 0);
      assert.equal(finalTurn1Text.stdout().includes("trn_cli_056"), false);
      assert.equal(
        finalTurn1Text.stdout().includes("FINAL_TURN_ERROR_LEAK_GUARD"),
        false,
      );
      assert.match(
        finalTurn1Text.stdout(),
        /Prompt: HISTORICAL_TURN_1_PROMPT/u,
      );
      assert.match(finalTurn1Text.stdout(), /Result: HISTORICAL_TURN_1_REPLY/u);

      // 4. Drill down from returned IDs without any local node/daemon:
      // turns, logs (including session-level null-turnId milestones), ledger, tools, tool, transcript.
      const sesIdFromDetail = finalSesData.session.sessionId;
      const turn1IdFromDetail = finalTurn1Data.turn.turnId;

      const turnsDrill = testRuntime({
        args: ["turns", sesIdFromDetail, "--limit", "100"],
        env,
      });
      assert.equal(await runCli(turnsDrill.runtime), 0);
      const turnsPage = turnsPageResponseSchema.parse(
        parseStructuredData(turnsDrill.stdout()),
      );
      assert.equal(turnsPage.items.length, 56);

      const logsDrill = testRuntime({
        args: ["logs", sesIdFromDetail, "--after-seq", "0"],
        env,
      });
      assert.equal(await runCli(logsDrill.runtime), 0);
      const logEvents = logsDrill
        .stdout()
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly kind: string;
              readonly data?: MilestoneEvent;
            },
        )
        .filter((item) => item.kind === "record")
        .map((item) => milestoneEventSchema.parse(item.data));
      assert.equal(logEvents.length, 58);
      const sessionOnlyMilestones = logEvents.filter(
        (m) => m.turnId === undefined,
      );
      assert.deepStrictEqual(
        sessionOnlyMilestones.map((m) => m.kind),
        ["session.created", "session.closed"],
      );

      const ledgerDrill = testRuntime({
        args: ["ledger", turn1IdFromDetail],
        env,
      });
      assert.equal(await runCli(ledgerDrill.runtime), 0);
      const ledgerPage = ledgerPageResponseSchema.parse(
        parseStructuredData(ledgerDrill.stdout()),
      );
      assert.equal(ledgerPage.items[0]?.ledgerId, "ldg_cli_1");

      const toolsDrill = testRuntime({
        args: ["tools", turn1IdFromDetail],
        env,
      });
      assert.equal(await runCli(toolsDrill.runtime), 0);
      const toolsPage = toolsPageResponseSchema.parse(
        parseStructuredData(toolsDrill.stdout()),
      );
      assert.equal(toolsPage.items[0]?.toolCallId, "tc_cli_1");

      const toolDrill = testRuntime({
        args: ["tool", turn1IdFromDetail, toolsPage.items[0].toolCallId],
        env,
      });
      assert.equal(await runCli(toolDrill.runtime), 0);
      const toolDetail = toolCallDetailResponseSchema.parse(
        parseStructuredData(toolDrill.stdout()),
      );
      assert.equal(toolDetail.input.contentText, '{"path":"src/index.ts"}');
      assert.equal(toolDetail.output.contentText, "export const ok = true;");

      const transcriptDrill = testRuntime({
        args: ["transcript", turn1IdFromDetail],
        env,
      });
      assert.equal(await runCli(transcriptDrill.runtime), 0);
      const txPage = transcriptPageResponseSchema.parse(
        parseStructuredData(transcriptDrill.stdout()),
      );
      assert.deepStrictEqual(
        txPage.items.map((e) => e.entryId),
        ["ent_cli_tc1_in", "ent_cli_tc1_out"],
      );
    },
  );

  void it("rejects missing or legacy X-Star-Archive-Protocol headers with PROTOCOL_INCOMPATIBLE across JSON queries, milestones, export, and attachments without writing files, while mapping valid v2 404 to NOT_FOUND", async (t) => {
    const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-proto-v2-"));
    let mode:
      | "missing_200"
      | "v1_200"
      | "missing_404"
      | "v1_404"
      | "v2_404"
      | "v2_nodes_ok" = "missing_200";
    const requestedPaths: string[] = [];

    const server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requestedPaths.push(url.pathname);
      if (mode === "v2_nodes_ok") {
        res.writeHead(200, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          "x-star-hub-version": "9.9.9",
        });
        res.end(JSON.stringify({ items: [], totalCount: 0 }));
        return;
      }
      if (mode === "v2_404") {
        res.writeHead(404, {
          "content-type": "application/json",
          [HUB_ARCHIVE_PROTOCOL_HEADER]: HUB_ARCHIVE_PROTOCOL_VERSION,
          "x-star-hub-version": "9.9.9",
        });
        res.end(
          JSON.stringify({
            code: "NODE_NOT_FOUND",
            message: "Node 'node_absent' not found.",
          }),
        );
        return;
      }

      const headers: Record<string, string> = {};
      if (mode === "v1_200" || mode === "v1_404") {
        headers[HUB_ARCHIVE_PROTOCOL_HEADER] = "1";
      }
      const status = mode === "missing_404" || mode === "v1_404" ? 404 : 200;
      if (url.pathname === "/api/v2/export/jsonl") {
        res.writeHead(status, {
          ...headers,
          "content-type": "application/x-ndjson",
        });
        res.end('{"shouldNot":"beWritten"}\n');
        return;
      }
      if (url.pathname.startsWith("/api/v2/attachments/")) {
        res.writeHead(status, {
          ...headers,
          "content-type": "application/octet-stream",
        });
        res.end(Buffer.from("do-not-write-this-attachment", "utf8"));
        return;
      }
      res.writeHead(status, {
        ...headers,
        "content-type": "application/json",
      });
      res.end(
        status === 404
          ? JSON.stringify({
              code: "SESSION_NOT_FOUND",
              message: "Legacy 404",
            })
          : JSON.stringify({ items: [], totalCount: 0 }),
      );
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    t.after(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      rmSync(workDir, { recursive: true, force: true });
    });

    const addr = server.address();
    assert.ok(addr !== null && typeof addr !== "string");
    const env = {
      STAR_HUB_READ_URL: `http://127.0.0.1:${String(addr.port)}`,
      STAR_HUB_READ_TOKEN: "read-tok-v2-check",
    };

    const existingAttachment = path.join(workDir, "existing-att.bin");
    writeFileSync(existingAttachment, "keep-existing-attachment", "utf8");
    const exportDirNew = path.join(workDir, "never-created-export");

    for (const incompatibleMode of [
      "missing_200",
      "v1_200",
      "missing_404",
      "v1_404",
    ] as const) {
      mode = incompatibleMode;

      // JSON query
      const nodesRun = testRuntime({ args: ["nodes"], env });
      assert.equal(await runCli(nodesRun.runtime), 1, incompatibleMode);
      assert.equal(nodesRun.stdout(), "");
      assert.equal(
        parseStructuredFailure(nodesRun.stderr()).data.code,
        "PROTOCOL_INCOMPATIBLE",
        incompatibleMode,
      );

      // Text output includes actionable Hub URL / protocol guidance
      const textRun = testRuntime({
        args: ["nodes", "--output", "text"],
        env,
      });
      assert.equal(await runCli(textRun.runtime), 1, incompatibleMode);
      assert.match(textRun.stderr(), /\[PROTOCOL_INCOMPATIBLE\]/u);
      assert.match(textRun.stderr(), /X-Star-Archive-Protocol/u);

      // Milestones stream (and no cross-scope fallback on headerless/v1 404)
      requestedPaths.length = 0;
      const logsRun = testRuntime({ args: ["logs", "ses_proto_check"], env });
      assert.equal(await runCli(logsRun.runtime), 1, incompatibleMode);
      const logsParsed = parseMilestoneJsonlOutput(logsRun.stdout());
      assert.deepStrictEqual(logsParsed.milestones, [], incompatibleMode);
      assert.equal(logsParsed.streamSuccessCount, 0, incompatibleMode);
      assert.equal(
        parseStructuredFailure(logsRun.stderr()).data.code,
        "PROTOCOL_INCOMPATIBLE",
        incompatibleMode,
      );
      assert.deepStrictEqual(requestedPaths, [
        "/api/v2/sessions/ses_proto_check/milestones",
      ]);

      // Export stream must not create target directory or transcript.jsonl
      const exportRun = testRuntime({
        args: ["export", "--out", exportDirNew],
        env,
      });
      assert.equal(await runCli(exportRun.runtime), 1, incompatibleMode);
      assert.equal(
        parseStructuredFailure(exportRun.stderr()).data.code,
        "PROTOCOL_INCOMPATIBLE",
        incompatibleMode,
      );
      assert.equal(existsSync(exportDirNew), false, incompatibleMode);

      // Attachment download must not create new file or overwrite existing file
      const newAttachment = path.join(
        workDir,
        `never-written-${incompatibleMode}.bin`,
      );
      const attNewRun = testRuntime({
        args: ["attachment", "att_proto_1", "--out", newAttachment],
        env,
      });
      assert.equal(await runCli(attNewRun.runtime), 1, incompatibleMode);
      assert.equal(
        parseStructuredFailure(attNewRun.stderr()).data.code,
        "PROTOCOL_INCOMPATIBLE",
        incompatibleMode,
      );
      assert.equal(existsSync(newAttachment), false, incompatibleMode);

      const attExistingRun = testRuntime({
        args: ["attachment", "att_proto_1", "--out", existingAttachment],
        env,
      });
      assert.equal(await runCli(attExistingRun.runtime), 1, incompatibleMode);
      assert.equal(
        readFileSync(existingAttachment, "utf8"),
        "keep-existing-attachment",
        incompatibleMode,
      );
    }

    // Valid v2 404 maps to NOT_FOUND (not PROTOCOL_INCOMPATIBLE), even with different package version header.
    mode = "v2_404";
    const notFoundRun = testRuntime({ args: ["node", "node_absent"], env });
    assert.equal(await runCli(notFoundRun.runtime), 1);
    const nfErr = JSON.parse(notFoundRun.stderr()) as {
      readonly variant: string;
      readonly data: { readonly code: string };
    };
    assert.equal(nfErr.variant, "notFound");
    assert.equal(nfErr.data.code, "NOT_FOUND");

    // Valid v2 200 interoperates regardless of component package version header.
    mode = "v2_nodes_ok";
    const okRun = testRuntime({ args: ["nodes"], env });
    assert.equal(await runCli(okRun.runtime), 0);
    assert.deepStrictEqual(parseStructuredData(okRun.stdout()), {
      items: [],
      totalCount: 0,
    });
  });
});
