import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import type { HubApi } from "@star/api/rpc";
import type {
  HubDiagnostics,
  HubExportRecord,
  HubModelsResponse,
  HubNodeDetailResponse,
  HubNodesResponse,
  HubSessionDetailResponse,
  HubSessionsResponse,
  HubTurnDetailResponse,
  TranscriptRecord,
} from "@star/protocol";
import { hc } from "hono/client";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runCli, type CliRuntime } from "../../src/main.ts";
import {
  LARGE_SECRET_BODY,
  MULTI_SLASH_MODEL,
  TEST_READ_TOKEN,
  seedPrimaryHubDataset,
  seedSecondaryHubDataset,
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

void describe("S1 star-hub CLI contract, queries, auth, error handling, and streaming export", () => {
  void it(
    "exposes --help, --version, and native v6 --schema discovery without network access",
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
      assert.equal(dirDoc.schemaVersion, "6");
      assert.ok(dirDoc.children.some((c) => c.command === "export"));
      assert.equal(
        dirDoc.children.some((c) => c.command === "lookup"),
        false,
      );

      for (const cmd of ["nodes", "models", "sessions", "export"]) {
        const summary = testRuntime({ args: [cmd, "--schema"] });
        assert.equal(await runCli(summary.runtime), 0);
        const doc = JSON.parse(summary.stdout()) as {
          readonly kind: string;
          readonly command: string;
        };
        assert.equal(doc.kind, "summary");
        assert.equal(doc.command, cmd);
      }

      for (const badArgs of [
        ["unknown-cmd"],
        ["models", "--limit", "0"],
        ["session", "ses_1", "--cursor", "abc"],
        ["nodes", "--json", "--output", "text"],
      ]) {
        const invalid = testRuntime({ args: badArgs });
        assert.equal(await runCli(invalid.runtime), 2);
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
      const workDir = mkdtempSync(path.join(tmpdir(), "star-hub-s1-work-"));

      t.after(async () => {
        await hubA.stop();
        await hubB.stop();
        await trap.close();
        rmSync(workDir, { recursive: true, force: true });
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

      // 1. Missing both --hub-url and STAR_HUB_URL -> clear error mentioning both.
      const missingUrl = testRuntime({ args: ["nodes"], env: {} });
      assert.equal(await runCli(missingUrl.runtime), 1);
      assert.equal(missingUrl.stdout(), "");
      const missingFail = parseStructuredFailure(missingUrl.stderr());
      assert.equal(missingFail.data.code, "MISSING_HUB_URL");
      assert.match(missingFail.data.message, /--hub-url/u);
      assert.match(missingFail.data.message, /STAR_HUB_URL/u);

      // 2. --hub-url overrides STAR_HUB_URL (Hub B vs Hub A), invalid --hub-url never falls back.
      const hubBViaOverride = testRuntime({
        args: ["nodes", "--hub-url", hubB.baseUrl, "--token", hubB.readToken],
        env: {
          STAR_HUB_URL: hubA.baseUrl,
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
          STAR_HUB_URL: hubA.baseUrl,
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
          STAR_HUB_URL: hubA.baseUrl,
          STAR_HUB_READ_TOKEN: hubA.readToken,
        },
      });
      assert.equal(await runCli(unreachableRes.runtime), 1);
      assert.equal(
        parseStructuredFailure(unreachableRes.stderr()).data.code,
        "HUB_UNREACHABLE",
      );

      // 3. Auth: missing/wrong token -> 401; ingest token -> 403; read token cannot ingest (403).
      const noTokenRes = testRuntime({
        args: ["nodes", "--hub-url", hubA.baseUrl],
        env: {},
      });
      assert.equal(await runCli(noTokenRes.runtime), 1);
      assert.equal(
        parseStructuredFailure(noTokenRes.stderr()).data.statusCode,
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
      const readOnIngestRes = await hubAClient.api.v1.ingest.batch.$post(
        {
          json: {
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
          },
        },
        { headers: { authorization: `Bearer ${hubA.readToken}` } },
      );
      assert.equal(readOnIngestRes.status, 403);

      const envA = {
        STAR_HUB_URL: hubA.baseUrl,
        STAR_HUB_READ_TOKEN: hubA.readToken,
      };

      // 4. Nodes & Quota parity (text + --json) & direct API cross-check.
      const nodesJsonRes = testRuntime({
        args: ["nodes", "--json"],
        env: envA,
      });
      assert.equal(await runCli(nodesJsonRes.runtime), 0);
      const nodesJson = parseStructuredData<HubNodesResponse>(
        nodesJsonRes.stdout(),
      );
      const nodesDirect = await hubAClient.api.v1.nodes.$get(undefined, {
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
      assert.match(lostSessionFilterRes.stdout(), /status=lost/u);

      // 7. On-demand session, turn, entry, and attachment reads (unknown/lost/thought variants/native_other).
      const sessionDetailRes = testRuntime({
        args: ["session", "ses_alpha_multi", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(sessionDetailRes.runtime), 0);
      assert.match(sessionDetailRes.stdout(), /thought \(full-text\)/u);
      assert.match(
        sessionDetailRes.stdout(),
        /thought_summary \(summary-only\)/u,
      );
      assert.match(sessionDetailRes.stdout(), /omittedBytes=4096/u);
      assert.match(sessionDetailRes.stdout(), /parent=tc_alpha_parent/u);
      assert.match(sessionDetailRes.stdout(), /status=lost/u);

      const unknownSessionRes = testRuntime({
        args: ["session", "ses_alpha_unknown", "--output", "text"],
        env: envA,
      });
      assert.equal(await runCli(unknownSessionRes.runtime), 0);
      assert.match(unknownSessionRes.stdout(), /status=unknown/u);
      assert.match(
        unknownSessionRes.stdout(),
        /thought \(counts-only\/no-text\)/u,
      );
      assert.match(
        unknownSessionRes.stdout(),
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
        args: ["session", "ses_alpha_multi", "--cursor", "1", "--limit", "2"],
        env: envA,
      });
      assert.equal(await runCli(sessionJsonRes.runtime), 0);
      const sessionJson = parseStructuredData<HubSessionDetailResponse>(
        sessionJsonRes.stdout(),
      );
      assert.equal(sessionJson.session.summaryStatus, "lost");
      assert.equal(sessionJson.transcriptEntries.length, 2);
      assert.equal(sessionJson.transcriptEntries[0]?.sequence, 2);

      const turnJsonRes = testRuntime({
        args: ["turn", "trn_alpha_1"],
        env: envA,
      });
      assert.equal(await runCli(turnJsonRes.runtime), 0);
      const turnJson = parseStructuredData<HubTurnDetailResponse>(
        turnJsonRes.stdout(),
      );
      assert.equal(turnJson.turn.turnId, "trn_alpha_1");
      assert.equal(turnJson.toolCalls.length, 2);
      assert.equal(
        turnJson.usageLedger[0]?.cost?.source,
        "harness_reported_actual",
      );

      const singleAttPath = path.join(workDir, "downloaded-single.bin");
      const singleAttCmd = testRuntime({
        args: ["attachment", "att_s4_bin", "--out", singleAttPath],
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
          "att_s4_ext",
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
        if (reqPath === "/api/v1/export/jsonl") {
          if (mode === "mid_line") {
            res.writeHead(200, { "content-type": "application/x-ndjson" });
            res.write(`${JSON.stringify(validRecord1)}\n`);
            res.end('{"entryId":"ent_partial"');
            return;
          }
          if (mode === "chunk_drop") {
            res.writeHead(200, {
              "content-type": "application/x-ndjson",
              "transfer-encoding": "chunked",
            });
            res.write(`${JSON.stringify(validRecord1)}\n`, () => {
              res.socket?.destroy();
            });
            return;
          }
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.end(`${JSON.stringify(validRecord1)}\n`);
          return;
        }
        if (reqPath === "/api/v1/attachments/att_trunc_1") {
          if (mode === "att_drop") {
            res.writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": String(attPayload.byteLength),
              "x-content-sha256": attSha,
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
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
        rmSync(workDir, { recursive: true, force: true });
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
      }
    },
  );
});
