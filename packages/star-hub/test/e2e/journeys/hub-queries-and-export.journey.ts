import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import {
  archiveExportRecordSchema,
  ledgerPageResponseSchema,
  type ArchiveExportRecord,
  type HubDiagnostics,
  type HubModelsResponse,
  type HubNodesResponse,
  type HubSessionDetailResponse,
  type HubSessionsResponse,
  type TranscriptPageResponse,
  type TranscriptRecord,
} from "@star/protocol";

import {
  LARGE_SECRET_BODY,
  MULTI_SLASH_MODEL,
  seedPrimaryHubDataset,
  seedSecondaryHubDataset,
  startBuiltHubServer,
  startExternalTrapServer,
  type SeededHubDataset,
  type StartedHubServer,
  type TrapHttpServer,
} from "../../support/hub-test-harness.ts";
import type { CliJourney, CliJourneyContext } from "../journey.ts";

type JourneyState = {
  readonly hubA: StartedHubServer;
  readonly hubB: StartedHubServer;
  readonly trap: TrapHttpServer;
  readonly seeded: SeededHubDataset;
  readonly exportInitialDir: string;
  readonly exportFilteredDir: string;
  readonly exportStrictDir: string;
  hubsStopped: boolean;
};

const states = new Map<string, JourneyState>();

function parseEnvelopeData<T>(stdout: string): T {
  const parsed = JSON.parse(stdout) as {
    readonly schemaVersion: string;
    readonly kind: string;
    readonly data: T;
  };
  assert.equal(parsed.schemaVersion, "3");
  assert.equal(parsed.kind, "data");
  return parsed.data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertForbiddenTokenFailure(options: {
  readonly result: {
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  };
  readonly ingestToken: string;
  readonly readToken: string;
}): void {
  assert.equal(options.result.exitCode, 1);
  assert.equal(options.result.stdout, "");
  assert.equal(
    options.result.stderr.includes(options.ingestToken),
    false,
    "HTTP 403 diagnostic must not leak ingest token plaintext",
  );
  assert.equal(
    options.result.stderr.includes(options.readToken),
    false,
    "HTTP 403 diagnostic must not leak read token plaintext",
  );
  const parsed: unknown = JSON.parse(options.result.stderr);
  if (!isRecord(parsed)) {
    assert.fail("Expected JSON failure object");
  }
  assert.equal(parsed.schemaVersion, "3");
  assert.equal(parsed.kind, "failure");
  assert.equal(parsed.variant, "requestFailed");
  const data = parsed.data;
  if (!isRecord(data)) {
    assert.fail("Expected failure data object");
  }
  assert.equal(data.code, "FORBIDDEN");
  assert.equal(data.statusCode, 403);
  if (typeof data.message !== "string") {
    assert.fail("Expected failure message string");
  }
  assert.match(data.message, /403/u);
  assert.match(data.message, /read-only/iu);
}

const journey: CliJourney = {
  name: "hub-queries-and-export",
  modes: ["source", "packed"],

  async setup(context: CliJourneyContext) {
    const trap = await startExternalTrapServer();
    const hubA = await startBuiltHubServer();
    const hubB = await startBuiltHubServer({
      ingestToken: "hub-b-ingest-token",
      readToken: "hub-b-read-token",
    });

    try {
      const seeded = await seedPrimaryHubDataset({
        baseUrl: hubA.baseUrl,
        ingestToken: hubA.ingestToken,
        externalTrapUrl: trap.url,
      });
      await seedSecondaryHubDataset({
        baseUrl: hubB.baseUrl,
        ingestToken: hubB.ingestToken,
      });

      const exportStrictDir = path.join(context.workDir, "export-strict-gap");
      mkdirSync(exportStrictDir, { recursive: true });
      writeFileSync(
        path.join(exportStrictDir, "unrelated.txt"),
        "keep-hub-unrelated",
        "utf8",
      );

      states.set(context.workDir, {
        hubA,
        hubB,
        trap,
        seeded,
        exportInitialDir: path.join(context.workDir, "export-initial"),
        exportFilteredDir: path.join(context.workDir, "export-filtered"),
        exportStrictDir,
        hubsStopped: false,
      });
    } catch (error) {
      await hubA.stop();
      await hubB.stop();
      await trap.close();
      throw error;
    }
  },

  commands(context: CliJourneyContext) {
    const state = states.get(context.workDir);
    if (state === undefined) {
      throw new Error("Missing Hub journey setup state.");
    }
    const envHubA = {
      STAR_HUB_READ_URL: state.hubA.baseUrl,
      STAR_HUB_READ_TOKEN: state.hubA.readToken,
    };
    return [
      {
        name: "0: missing hub url",
        args: ["nodes"],
        env: { STAR_HUB_READ_URL: "", STAR_HUB_READ_TOKEN: "" },
      },
      {
        name: "1: --hub-url overrides STAR_HUB_READ_URL to Hub B",
        args: [
          "nodes",
          "--hub-url",
          state.hubB.baseUrl,
          "--token",
          state.hubB.readToken,
        ],
        env: envHubA,
      },
      {
        name: "2: ingest token rejected with 403",
        args: ["nodes", "--token", state.hubA.ingestToken],
        env: envHubA,
      },
      {
        name: "3: nodes query on Hub A",
        args: ["nodes"],
        env: envHubA,
      },
      {
        name: "4: models multi-slash filter",
        args: ["models", "--model", MULTI_SLASH_MODEL],
        env: envHubA,
      },
      {
        name: "5: models dual provider list text",
        args: ["models", "--node", "node-alpha", "--output", "text"],
        env: envHubA,
      },
      {
        name: "6: sessions list without bodies",
        args: ["sessions", "--limit", "2"],
        env: envHubA,
      },
      {
        name: "7: session detail slim overview",
        args: ["session", "ses_alpha_multi"],
        env: envHubA,
      },
      {
        name: "8: entry detail on demand (native_other + unknown fields)",
        args: ["entry", "ent_unknown_native_other"],
        env: envHubA,
      },
      {
        name: "9: diagnostics Hub vs node snapshots",
        args: ["diagnostics"],
        env: envHubA,
      },
      {
        name: "10: cross-page export node-alpha",
        args: [
          "export",
          "--node",
          "node-alpha",
          "--out",
          state.exportInitialDir,
        ],
        env: envHubA,
      },
      {
        name: "11: filtered time-window export",
        args: [
          "export",
          "--session",
          "ses_alpha_multi",
          "--from",
          "2026-12-13T10:01:00.000Z",
          "--to",
          "2026-12-13T10:02:00.000Z",
          "--out",
          state.exportFilteredDir,
        ],
        env: envHubA,
      },
      {
        name: "12: strict export rejects gapped node-alpha without clobbering unrelated files",
        args: [
          "export",
          "--node",
          "node-alpha",
          "--strict",
          "--out",
          state.exportStrictDir,
        ],
        env: envHubA,
      },
      {
        name: "13: ingest token via STAR_HUB_READ_TOKEN rejected with 403",
        args: ["sessions", "--hub-url", state.hubA.baseUrl],
        env: {
          STAR_HUB_READ_URL: "",
          STAR_HUB_READ_TOKEN: state.hubA.ingestToken,
        },
      },
      {
        name: "14: ledger session query",
        args: ["ledger", "ses_alpha_multi"],
        env: envHubA,
      },
      {
        name: "15: ledger empty turn query",
        args: ["ledger", "trn_alpha_2"],
        env: envHubA,
      },
      {
        name: "16: ledger text zero vs missing",
        args: ["ledger", "trn_unknown_1", "--output", "text"],
        env: envHubA,
      },
      {
        name: "17: logs session includes session-level null-turnId milestones",
        args: ["logs", "ses_alpha_multi"],
        env: envHubA,
      },
      {
        name: "18: logs turn-scoped text with --after-seq",
        args: ["logs", "trn_alpha_1", "--after-seq", "1", "--output", "text"],
        env: envHubA,
      },
      {
        name: "19: logs empty session returns streamSuccess with zero records",
        args: ["logs", "ses_beta_1"],
        env: envHubA,
      },
      {
        name: "20: logs unknown ID fails with notFound",
        args: ["logs", "ses_missing_journey"],
        env: envHubA,
      },
      {
        name: "21: transcript page on demand without bundled session arrays",
        args: ["transcript", "ses_alpha_multi", "--limit", "2"],
        env: envHubA,
      },
    ];
  },

  async assertions({ context, results }) {
    const state = states.get(context.workDir);
    if (state === undefined) {
      throw new Error("Missing Hub journey setup state.");
    }

    // 0: missing URL fails cleanly.
    assert.equal(results[0]?.exitCode, 1);
    assert.match(results[0]?.stderr ?? "", /STAR_HUB_READ_URL/u);

    // 1: --hub-url overrides STAR_HUB_READ_URL to Hub B.
    assert.equal(results[1]?.exitCode, 0);
    assert.equal(results[1]?.stderr, "");
    const hubBNodes = parseEnvelopeData<HubNodesResponse>(
      results[1]?.stdout ?? "",
    );
    assert.deepStrictEqual(
      hubBNodes.items.map((n) => n.nodeId),
      ["node-hub-b"],
    );

    // 2: ingest token rejected with 403 without leaking token plaintext.
    assertForbiddenTokenFailure({
      result: results[2]!,
      ingestToken: state.hubA.ingestToken,
      readToken: state.hubA.readToken,
    });

    // 3: nodes query on Hub A (account quota isolated, single-provider quota isolated).
    assert.equal(results[3]?.exitCode, 0);
    const nodesA = parseEnvelopeData<HubNodesResponse>(
      results[3]?.stdout ?? "",
    );
    assert.deepStrictEqual(
      nodesA.items.map((n) => n.nodeId),
      ["node-alpha", "node-beta"],
    );
    const alphaNode = nodesA.items[0]!;
    const ocQuota = alphaNode.quotaSnapshots.find(
      (q) => q.harness === "opencode",
    )!;
    assert.equal(ocQuota.windows.length, 1);
    assert.equal(ocQuota.windows[0]?.provider, "star-one");

    // 4 & 5: multi-slash model filter + dual-provider separation + no account quota.
    assert.equal(results[4]?.exitCode, 0);
    const filteredModels = parseEnvelopeData<HubModelsResponse>(
      results[4]?.stdout ?? "",
    );
    assert.equal(filteredModels.totalCount, 1);
    assert.equal(filteredModels.items[0]?.model, MULTI_SLASH_MODEL);

    assert.equal(results[5]?.exitCode, 0);
    assert.match(results[5]?.stdout ?? "", /provider=star-one/u);
    assert.match(results[5]?.stdout ?? "", /provider=star-two/u);
    assert.equal((results[5]?.stdout ?? "").includes("primary_5h"), false);

    // 6: sessions list carries no large detail body.
    assert.equal(results[6]?.exitCode, 0);
    assert.equal((results[6]?.stdout ?? "").includes(LARGE_SECRET_BODY), false);
    const sessionsPage = parseEnvelopeData<HubSessionsResponse>(
      results[6]?.stdout ?? "",
    );
    assert.equal(sessionsPage.totalCount, 4);
    assert.equal(sessionsPage.items.length, 2);

    // 7: session detail on demand (slim overview without embedded arrays or large bodies).
    assert.equal(results[7]?.exitCode, 0);
    assert.equal((results[7]?.stdout ?? "").includes(LARGE_SECRET_BODY), false);
    const sessionDetail = parseEnvelopeData<HubSessionDetailResponse>(
      results[7]?.stdout ?? "",
    );
    assert.equal(sessionDetail.session.summaryStatus, "lost");
    assert.equal(sessionDetail.turnsCount, 2);
    assert.equal(sessionDetail.latestTurn?.turnId, "trn_alpha_2");
    assert.equal(sessionDetail.toolCallsCount, 2);
    assert.equal(sessionDetail.transcriptEntriesCount, 6);
    assert.equal(sessionDetail.transcriptGapsCount, 1);
    assert.equal(sessionDetail.milestonesCount, 4);
    assert.equal(sessionDetail.usageLedgerCount, 1);
    assert.equal(Object.hasOwn(sessionDetail, "turns"), false);
    assert.equal(Object.hasOwn(sessionDetail, "toolCalls"), false);
    assert.equal(Object.hasOwn(sessionDetail, "transcriptEntries"), false);
    assert.equal(Object.hasOwn(sessionDetail, "nextTranscriptCursor"), false);
    assert.equal(Object.hasOwn(sessionDetail, "milestones"), false);
    assert.equal(Object.hasOwn(sessionDetail, "usageLedger"), false);

    // 8: entry detail on demand.
    assert.equal(results[8]?.exitCode, 0);
    const entryDetail = parseEnvelopeData<TranscriptRecord>(
      results[8]?.stdout ?? "",
    );
    assert.equal(entryDetail.nativeType, "codex.vendor_telemetry");
    assert.deepStrictEqual(
      (entryDetail as Record<string, unknown>).vendorExtensionTag,
      { tier: "custom", preserved: true },
    );

    // 9: diagnostics.
    assert.equal(results[9]?.exitCode, 0);
    const diag = parseEnvelopeData<HubDiagnostics>(results[9]?.stdout ?? "");
    assert.equal(diag.storage.sessionsCount, 4);
    assert.equal(diag.nodes.length, 2);

    // 10 & 11: exports succeeded and trap server received 0 requests.
    assert.equal(results[10]?.exitCode, 0);
    assert.equal(results[11]?.exitCode, 0);
    assert.equal(state.trap.requestCount(), 0);

    // 12: --strict rejected gapped records while leaving unrelated files intact.
    assert.equal(results[12]?.exitCode, 1);
    assert.match(results[12]?.stderr ?? "", /EXPORT_INCOMPLETE/u);
    assert.equal(
      existsSync(path.join(state.exportStrictDir, "archive.jsonl")),
      false,
    );
    assert.equal(
      readFileSync(path.join(state.exportStrictDir, "unrelated.txt"), "utf8"),
      "keep-hub-unrelated",
    );

    // 13: ingest token passed via STAR_HUB_READ_TOKEN rejected with 403 and redacted.
    assertForbiddenTokenFailure({
      result: results[13]!,
      ingestToken: state.hubA.ingestToken,
      readToken: state.hubA.readToken,
    });

    // 14-16: ledger session, empty turn, and text zero-vs-missing assertions.
    assert.equal(results[14]?.exitCode, 0);
    const ledgerSession = ledgerPageResponseSchema.parse(
      parseEnvelopeData(results[14]?.stdout ?? ""),
    );
    assert.equal(ledgerSession.items.length, 1);
    assert.equal(ledgerSession.items[0]?.ledgerId, "ldg_alpha_1");
    assert.equal(ledgerSession.quotaSnapshots[0]?.snapshotId, "qsn_alpha_oc");

    assert.equal(results[15]?.exitCode, 0);
    const ledgerEmptyTurn = ledgerPageResponseSchema.parse(
      parseEnvelopeData(results[15]?.stdout ?? ""),
    );
    assert.equal(ledgerEmptyTurn.turnId, "trn_alpha_2");
    assert.deepStrictEqual(ledgerEmptyTurn.items, []);
    assert.deepStrictEqual(ledgerEmptyTurn.quotaSnapshots, []);

    assert.equal(results[16]?.exitCode, 0);
    assert.ok((results[16]?.stdout ?? "").includes("out=0"));
    assert.ok((results[16]?.stdout ?? "").includes("cost=unknown"));
    assert.ok((results[16]?.stdout ?? "").includes("incomplete=true"));

    // 17: logs session includes session.created/session.closed (turnId undefined) and ends with streamSuccess.
    assert.equal(results[17]?.exitCode, 0, results[17]?.stderr);
    assert.equal(results[17]?.stderr, "");
    const logsSessionLines = (results[17]?.stdout ?? "")
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as {
            readonly kind: string;
            readonly data?: {
              readonly sequence?: number;
              readonly kind?: string;
              readonly turnId?: string;
            };
          },
      );
    assert.equal(logsSessionLines.at(-1)?.kind, "streamSuccess");
    const sessionMilestones = logsSessionLines
      .filter((l) => l.kind === "record")
      .map((l) => l.data!);
    assert.deepStrictEqual(
      sessionMilestones.map((m) => [m.sequence, m.kind, m.turnId]),
      [
        [1, "session.created", undefined],
        [2, "turn.accepted", "trn_alpha_1"],
        [3, "turn.status_changed", "trn_alpha_2"],
        [4, "session.closed", undefined],
      ],
    );

    // 18: logs turn-scoped text mode prints [seq=2] line without JSON.
    assert.equal(results[18]?.exitCode, 0, results[18]?.stderr);
    assert.equal(results[18]?.stderr, "");
    assert.match(results[18]?.stdout ?? "", /^\[seq=2\] .*Turn 1 accepted$/mu);
    assert.equal((results[18]?.stdout ?? "").includes("streamSuccess"), false);

    // 19: empty milestones stream returns 0 records and 1 streamSuccess.
    assert.equal(results[19]?.exitCode, 0, results[19]?.stderr);
    const emptyLogsLines = (results[19]?.stdout ?? "")
      .trim()
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { readonly kind: string });
    assert.equal(emptyLogsLines.filter((l) => l.kind === "record").length, 0);
    assert.equal(emptyLogsLines.at(-1)?.kind, "streamSuccess");

    // 20: unknown ID fails exit 1 without streamSuccess.
    assert.equal(results[20]?.exitCode, 1);
    assert.equal((results[20]?.stdout ?? "").includes("streamSuccess"), false);
    assert.match(results[20]?.stderr ?? "", /NOT_FOUND/u);

    // 21: transcript page returns native cursor page without bundled detail arrays.
    assert.equal(results[21]?.exitCode, 0);
    const transcriptPage = parseEnvelopeData<TranscriptPageResponse>(
      results[21]?.stdout ?? "",
    );
    assert.equal(transcriptPage.sessionId, "ses_alpha_multi");
    assert.equal(transcriptPage.items.length, 2);
    assert.equal(typeof transcriptPage.nextCursor, "string");
    assert.equal(Object.hasOwn(transcriptPage, "turns"), false);
    assert.equal(Object.hasOwn(transcriptPage, "toolCalls"), false);
    assert.equal(Object.hasOwn(transcriptPage, "milestones"), false);
    assert.equal(Object.hasOwn(transcriptPage, "usageLedger"), false);

    // STOP BOTH HUBS completely before moving and verifying exported directories offline!
    await state.hubA.stop();
    await state.hubB.stop();
    await state.trap.close();
    state.hubsStopped = true;

    const movedInitialDir = path.join(
      context.workDir,
      "portable-archive-moved",
    );
    const movedFilteredDir = path.join(
      context.workDir,
      "portable-filtered-moved",
    );
    renameSync(state.exportInitialDir, movedInitialDir);
    renameSync(state.exportFilteredDir, movedFilteredDir);

    // Pure offline verification on moved export directories:
    const allArchiveRecords = readFileSync(
      path.join(movedInitialDir, "archive.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)));
    const allLines = allArchiveRecords
      .filter((r) => r.recordType === "transcript_entry")
      .toSorted(
        (a, b) =>
          a.sessionId.localeCompare(b.sessionId) || a.sequence - b.sequence,
      );
    assert.equal(allLines.length, state.seeded.totalPrimaryNodeEntries);

    // Verify deterministic session & sequence order across >100 cross-page entries.
    const sesMultiLines = allLines.filter(
      (r) => r.sessionId === "ses_alpha_multi",
    );
    assert.deepStrictEqual(
      sesMultiLines.map((r) => r.sequence),
      [1, 2, 3, 4, 5, 6],
    );
    const crossPageLines = allLines.filter(
      (r) => r.sessionId === "ses_cross_page",
    );
    assert.equal(crossPageLines.length, state.seeded.crossPageEntriesCount);
    assert.equal(crossPageLines[0]?.sequence, 1);
    assert.equal(
      crossPageLines.at(-1)?.sequence,
      state.seeded.crossPageEntriesCount,
    );

    // Verify gaps, unknown fields, relative attachment path, and exact attachment bytes.
    const gapLine = allLines.find((r) => r.entryId === "ent_alpha_gap");
    assert.equal(gapLine?.kind, "gap");
    assert.equal(gapLine?.completeness, "missing_gap");
    const gapTurn = allArchiveRecords.find(
      (r) => r.recordType === "turn" && r.turnId === gapLine?.turnId,
    );
    assert.equal(
      gapTurn?.recordType === "turn" ? gapTurn.status : undefined,
      "lost",
    );

    const nativeOtherLine = allLines.find(
      (r) => r.entryId === "ent_unknown_native_other",
    );
    assert.equal(nativeOtherLine?.nativeType, "codex.vendor_telemetry");
    assert.deepStrictEqual(
      (nativeOtherLine as Record<string, unknown>).vendorExtensionTag,
      { tier: "custom", preserved: true },
    );

    const attLine = allLines.find((r) => r.entryId === "ent_alpha_att");
    assert.equal(
      attLine?.attachment?.relativeExportPath,
      state.seeded.attachmentRelPath,
    );
    const movedAttPath = path.join(
      movedInitialDir,
      attLine.attachment.relativeExportPath,
    );
    assert.equal(existsSync(movedAttPath), true);
    assert.equal(
      Buffer.compare(
        readFileSync(movedAttPath),
        Buffer.from(state.seeded.attachmentBytes),
      ),
      0,
    );

    const extLine = allLines.find((r) => r.entryId === "ent_alpha_ext");
    assert.equal(extLine?.attachment?.delivery, "external_reference");
    assert.equal(extLine?.attachment?.relativeExportPath, undefined);

    // Verify filtered time-window export range after move.
    const filteredLines = readFileSync(
      path.join(movedFilteredDir, "archive.jsonl"),
      "utf8",
    )
      .trim()
      .split("\n")
      .map((line) => archiveExportRecordSchema.parse(JSON.parse(line)))
      .filter(
        (
          r,
        ): r is Extract<
          ArchiveExportRecord,
          { recordType: "transcript_entry" }
        > => r.recordType === "transcript_entry",
      )
      .toSorted((a, b) => a.sequence - b.sequence);
    assert.deepStrictEqual(
      filteredLines.map((r) => r.entryId),
      ["ent_alpha_msg", "ent_alpha_att", "ent_alpha_gap", "ent_alpha_ext"],
    );
  },

  async teardown(context: CliJourneyContext) {
    const state = states.get(context.workDir);
    if (state === undefined) {
      return;
    }
    states.delete(context.workDir);
    if (!state.hubsStopped) {
      await state.hubA.stop();
      await state.hubB.stop();
      await state.trap.close();
    }
  },
};

export default journey;
