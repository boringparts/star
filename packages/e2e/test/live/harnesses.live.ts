import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  hubDiagnosticsSchema,
  hubModelsResponseSchema,
  hubNodesResponseSchema,
  hubSessionDetailResponseSchema,
  hubSessionsResponseSchema,
  hubTurnDetailResponseSchema,
  toolsPageResponseSchema,
  transcriptPageResponseSchema,
  transcriptRecordSchema,
  turnsPageResponseSchema,
  type DaemonDiagnostics,
  type ObservedTarget,
  type Turn,
} from "@star/protocol";
import {
  HarnessVersionMismatch,
  resolveHarnessVersionResult,
  verifyIsolatedHarness,
  type VerificationHarnessName,
  type VerifiedIsolatedHarness,
} from "@star/tooling-config/verification-env";

import {
  installCliPackages,
  type InstalledClis,
} from "../support/cli-install.ts";
import {
  assertGitRepoUnmodified,
  createIsolatedNodeContext,
  isPidAlive,
  parseCliDataEnvelope,
  parseCloseOutput,
  parseCreateOutput,
  parseExportSummaryOutput,
  parseInterruptOutput,
  parseMilestoneLogEvents,
  parseModelsOutput,
  parseSendOutput,
  parseSessionStatusOutput,
  parseWaitOutput,
  readDoctorSnapshot,
  redactSecretsFromText,
  runCliSubprocess,
  stopStarDaemonCleanly,
  waitForSessionsArchiveConfirmed,
  type CliExecResult,
  type IsolatedNodeContext,
  type PreCleanupCheckResult,
} from "../support/cli-runner.ts";
import {
  buildHubImages,
  type HubImages,
  startIsolatedHubCompose,
  type RunningHub,
} from "../support/hub-compose.ts";
import { moveAndVerifyOfflineArchiveExport } from "../support/verify-export.ts";
import {
  checkLiveTurn,
  liveStatus,
  selectLiveTarget,
  type LiveCheck,
  type LiveSelection,
  type LiveSharedChecks,
  type LiveTarget,
} from "./acceptance.ts";

type LiveContext = {
  readonly clis: InstalledClis;
  readonly hub: RunningHub;
  readonly nodeCtx: IsolatedNodeContext;
  readonly secrets: readonly string[];
};

type CompletedSession = {
  readonly secretA: string;
  readonly secretB: string;
  readonly sessionId: string;
  readonly worktreePath: string;
  readonly turn1Id: string;
  readonly turn2Id: string;
  readonly report: HarnessReport;
};

type ManagedProcessDiagnosticSnapshot = {
  readonly capturedAt: string;
  readonly daemonPid?: number | undefined;
  readonly managedProcesses: DaemonDiagnostics["workerPool"]["managedProcesses"];
  readonly error?: string | undefined;
};

type UnconfirmedStopRecord = {
  readonly harness: VerificationHarnessName;
  readonly sessionId: string;
  readonly turnId: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly snapshot: ManagedProcessDiagnosticSnapshot;
};

type HarnessReport = {
  readonly harness: VerificationHarnessName;
  readonly completedChecks: string[];
  status: LiveCheck["status"];
  stage: string;
  source?: string;
  queriedAt?: string;
  expectedVersion?: string;
  actualVersion?: string;
  catalogVersion?: string | undefined;
  requestedProvider?: string | undefined;
  requestedModel?: string | undefined;
  requestedEffort?: string | undefined;
  sessionId?: string | undefined;
  worktreePath?: string | undefined;
  turn1Id?: string | undefined;
  turn2Id?: string | undefined;
  nativeSessionIdTurn1?: string | undefined;
  nativeSessionIdTurn2?: string | undefined;
  observedTargetTurn1?: ObservedTarget | undefined;
  observedTargetTurn2?: ObservedTarget | undefined;
  turn1ToolsCount?: number | undefined;
  turn2ToolsCount?: number | undefined;
  worktreeFileChecks?:
    | {
        turn1ResultHasAOnly: boolean;
        turn1WorktreeCleanOfB: boolean;
        turn2ResultHasAThenB: boolean;
        closedKeepWorktreeIntact: boolean;
        originRepoUnmodified: boolean;
      }
    | undefined;
  hubArchiveVerified?: boolean | undefined;
  hubToolCallsCount?: number | undefined;
  hubTurn1ToolCallsCount?: number | undefined;
  hubTurn2ToolCallsCount?: number | undefined;
  hubAttachmentsCount?: number | undefined;
  offlineExportVerified?: boolean | undefined;
  offlineExportTranscriptRecordsCount?: number | undefined;
  offlineExportToolCallRecordsCount?: number | undefined;
  offlineExportTurn1ToolCallRecordsCount?: number | undefined;
  offlineExportTurn2ToolCallRecordsCount?: number | undefined;
  offlineExportDistinctToolCallIdsCount?: number | undefined;
  scenePreserved?: boolean | undefined;
  error?: string | undefined;
};

const PER_TURN_WAIT_TIMEOUT_MS = 240_000;

const COMMON_CREDENTIAL_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "MINIMAX_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "STAR_HUB_INGEST_TOKEN",
  "STAR_HUB_READ_TOKEN",
] as const;

function collectLiveRedactionSecrets(): string[] {
  const secretSet = new Set<string>();
  for (const key of COMMON_CREDENTIAL_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (val !== undefined && val.length > 0) {
      secretSet.add(val);
    }
  }
  for (const [key, rawValue] of Object.entries(process.env)) {
    if (
      rawValue !== undefined &&
      /(?:_API_KEY|_TOKEN|_SECRET)$/u.test(key) &&
      rawValue.trim().length >= 8
    ) {
      secretSet.add(rawValue.trim());
    }
  }
  return [...secretSet];
}

function redactLiveText(text: string, secrets: readonly string[]): string {
  // A provider may include credentials from its own login store in diagnostics.
  return redactSecretsFromText(text, secrets)
    .replace(/\b(Bearer|Basic)\s+[^\s"',}]+/giu, "$1 [REDACTED]")
    .replace(
      /((?:api[_-]?key|(?:access|refresh)[_-]?token|password)["']?\s*[:=]\s*["']?)[^\s"',}&]+/giu,
      "$1[REDACTED]",
    );
}

async function captureManagedProcessDiagnosticSnapshot(options: {
  readonly starBinPath: string;
  readonly nodeCtx: IsolatedNodeContext;
  readonly secrets: readonly string[];
}): Promise<ManagedProcessDiagnosticSnapshot> {
  try {
    const doctorData = await readDoctorSnapshot({
      starBinPath: options.starBinPath,
      cwd: options.nodeCtx.repoDir,
      env: options.nodeCtx.starEnv,
      refresh: false,
      timeoutMs: 15_000,
      redactSecrets: options.secrets,
    });
    assert.ok(
      doctorData.diagnostics !== undefined,
      "Expected running daemon diagnostics in captureManagedProcessDiagnosticSnapshot",
    );
    return {
      capturedAt: new Date().toISOString(),
      daemonPid: doctorData.diagnostics.pid,
      managedProcesses: doctorData.diagnostics.workerPool.managedProcesses,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      capturedAt: new Date().toISOString(),
      managedProcesses: [],
      error: redactSecretsFromText(rawMsg, options.secrets),
    };
  }
}

function stripProviderPrefix(
  modelName: string,
  provider: string | undefined,
): string {
  if (provider !== undefined && modelName.startsWith(`${provider}/`)) {
    return modelName.slice(provider.length + 1).toLowerCase();
  }
  return modelName.toLowerCase();
}

async function assertNoSecretInDirectoryTree(
  dirPath: string,
  forbiddenSecret: string,
): Promise<void> {
  const needle = Buffer.from(forbiddenSecret, "utf8");
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === ".git") {
      continue;
    }
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      await assertNoSecretInDirectoryTree(fullPath, forbiddenSecret);
      continue;
    }
    if (entry.isFile()) {
      const content = await readFile(fullPath);
      assert.equal(
        content.includes(needle),
        false,
        `Secret B leaked into worktree file ${fullPath} during Turn 1`,
      );
    }
  }
}

function assertObservedTargetContinuity(options: {
  readonly target: LiveTarget;
  readonly turn1: Turn;
  readonly turn2: Turn;
  readonly sessionObservedTarget?: ObservedTarget | undefined;
}): {
  readonly nativeSessionIdTurn1: string;
  readonly nativeSessionIdTurn2: string;
} {
  const { target, turn1, turn2, sessionObservedTarget } = options;
  const obs1 = turn1.observedTarget;
  const obs2 = turn2.observedTarget;

  const native1 = obs1?.nativeSessionId;
  const native2 = obs2?.nativeSessionId;
  assert.ok(
    native1 !== undefined && native1.length > 0,
    `${target.harness}: Turn 1 missing turn1.observedTarget.nativeSessionId`,
  );
  assert.ok(
    native2 !== undefined && native2.length > 0,
    `${target.harness}: Turn 2 missing turn2.observedTarget.nativeSessionId`,
  );
  assert.equal(
    native2,
    native1,
    `${target.harness}: nativeSessionId drifted across turns (${native1} -> ${native2})`,
  );
  if (sessionObservedTarget?.nativeSessionId !== undefined) {
    assert.equal(
      sessionObservedTarget.nativeSessionId,
      native1,
      `${target.harness}: session.observedTarget.nativeSessionId mismatched turn nativeSessionId (${sessionObservedTarget.nativeSessionId} != ${native1})`,
    );
  }

  for (const [turnLabel, obs] of [
    ["turn1", obs1],
    ["turn2", obs2],
  ] as const) {
    if (obs === undefined) {
      continue;
    }
    if (target.provider !== undefined && obs.provider !== undefined) {
      assert.equal(
        obs.provider,
        target.provider,
        `${target.harness} ${turnLabel}: observed provider '${obs.provider}' switched away from '${target.provider}'`,
      );
    }
    if (obs.model !== undefined) {
      const expectedBase = stripProviderPrefix(target.model, target.provider);
      const observedBase = stripProviderPrefix(
        obs.model,
        obs.provider ?? target.provider,
      );
      assert.ok(
        obs.model === target.model || observedBase === expectedBase,
        `${target.harness} ${turnLabel}: observed model '${obs.model}' drifted from requested '${target.model}'`,
      );
    }
    if (target.effort !== undefined && obs.effort !== undefined) {
      assert.equal(
        obs.effort,
        target.effort,
        `${target.harness} ${turnLabel}: observed effort '${obs.effort}' drifted from requested '${target.effort}'`,
      );
    }
  }

  if (obs1?.provider !== undefined && obs2?.provider !== undefined) {
    assert.equal(
      obs2.provider,
      obs1.provider,
      `${target.harness}: provider changed between Turn 1 and Turn 2`,
    );
  }
  if (obs1?.model !== undefined && obs2?.model !== undefined) {
    assert.equal(
      obs2.model,
      obs1.model,
      `${target.harness}: model changed between Turn 1 and Turn 2`,
    );
  }
  if (obs1?.effort !== undefined && obs2?.effort !== undefined) {
    assert.equal(
      obs2.effort,
      obs1.effort,
      `${target.harness}: effort changed between Turn 1 and Turn 2`,
    );
  }

  return {
    nativeSessionIdTurn1: native1,
    nativeSessionIdTurn2: native2,
  };
}

async function waitForTurnWithInterruptGuard(options: {
  readonly starBinPath: string;
  readonly nodeCtx: IsolatedNodeContext;
  readonly sessionId: string;
  readonly turnId: string;
  readonly label: string;
  readonly secrets: readonly string[];
  readonly onUnconfirmedStop: () => Promise<void>;
}): Promise<Turn> {
  const waitRes: CliExecResult = await runCliSubprocess(
    options.starBinPath,
    ["wait", "--all", options.turnId],
    {
      cwd: options.nodeCtx.repoDir,
      env: options.nodeCtx.starEnv,
      timeoutMs: PER_TURN_WAIT_TIMEOUT_MS,
      redactSecrets: options.secrets,
    },
  );

  if (!waitRes.timedOut && waitRes.exitCode === 0) {
    const waited = parseWaitOutput(waitRes.stdout, `${options.label} wait`);
    const turn = waited.turns.find((item) => item.turnId === options.turnId);
    if (waited.satisfied && turn !== undefined) {
      return turn;
    }
  }

  // On timeout or unsatisfied wait, issue `star interrupt` and verify termination cleanly.
  const interruptRes = await runCliSubprocess(
    options.starBinPath,
    ["interrupt", options.sessionId, "--turn", options.turnId],
    {
      cwd: options.nodeCtx.repoDir,
      env: options.nodeCtx.starEnv,
      timeoutMs: 25_000,
      redactSecrets: options.secrets,
    },
  );
  let interruptStatus = `exit=${String(interruptRes.exitCode)}`;
  if (interruptRes.exitCode === 0) {
    const parsedInt = parseInterruptOutput(
      interruptRes.stdout,
      `${options.label} interrupt`,
    );
    interruptStatus = parsedInt.status;
  }

  let confirmedStopped = false;
  const confirmDeadline = Date.now() + 25_000;
  while (Date.now() < confirmDeadline) {
    const statusRes = await runCliSubprocess(
      options.starBinPath,
      ["status", options.sessionId],
      {
        cwd: options.nodeCtx.repoDir,
        env: options.nodeCtx.starEnv,
        timeoutMs: 15_000,
        redactSecrets: options.secrets,
      },
    );
    if (statusRes.exitCode === 0) {
      const statusData = parseSessionStatusOutput(
        statusRes.stdout,
        `${options.label} interrupt confirm status`,
      );
      const st = statusData.latestTurn?.status;
      if (
        statusData.latestTurn?.turnId === options.turnId &&
        (st === "interrupted" || st === "completed" || st === "failed")
      ) {
        confirmedStopped = true;
        break;
      }
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 400);
    });
  }

  if (!confirmedStopped) {
    await options.onUnconfirmedStop();
    throw new Unverified(
      `${options.label} did not stop after interrupt (${interruptStatus}). Preserving scene at ${options.nodeCtx.rootDir}`,
    );
  }

  throw new Unverified(
    `${options.label} did not finish within ${String(PER_TURN_WAIT_TIMEOUT_MS)}ms. Interrupted cleanly (${interruptStatus}).`,
  );
}

class Unverified extends Error {}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function runLiveSession(
  context: LiveContext,
  report: HarnessReport,
  version: string,
  unconfirmedStops: UnconfirmedStopRecord[],
): Promise<CompletedSession | undefined> {
  const { nodeCtx, clis, secrets } = context;
  const { harness } = report;
  const starBinPath = clis.star.binPath;
  const runStar = async (args: readonly string[], timeoutMs = 25_000) => {
    const result = await runCliSubprocess(starBinPath, args, {
      cwd: nodeCtx.repoDir,
      env: nodeCtx.starEnv,
      timeoutMs,
      redactSecrets: secrets,
    });
    if (result.timedOut) {
      throw new Unverified(`star ${args[0]} timed out`);
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr || result.stdout;
      if (
        /HARNESS_(?:AUTH_FAILED|NOT_FOUND|SPAWN_FAILED)|MODEL_NOT_FOUND|RATE_LIMITED/u.test(
          detail,
        )
      ) {
        throw new Unverified(detail);
      }
      throw new Error(`star ${args[0]} failed. ${detail}`);
    }
    return result.stdout;
  };
  let closed = false;
  const preserve = async () => {
    nodeCtx.setPreserveOnCleanup(true);
    report.scenePreserved = true;
    unconfirmedStops.push({
      harness,
      sessionId: report.sessionId!,
      turnId: report.turn2Id ?? report.turn1Id,
      worktreePath: report.worktreePath,
      snapshot: await captureManagedProcessDiagnosticSnapshot({
        starBinPath,
        nodeCtx,
        secrets,
      }),
    });
  };

  try {
    report.stage = "preflight";
    const catalog = parseModelsOutput(
      await runStar(["models", "--refresh", "--harness", harness], 120_000),
    );
    assert.equal(catalog.archiveMode, "hub");
    report.catalogVersion = catalog.harnesses.find(
      (item) => item.harness === harness,
    )?.version;
    const preflight = selectLiveTarget({
      harness,
      version,
      catalog,
      model: report.requestedModel,
    });
    if (preflight.status !== "PASS") {
      report.status = preflight.status;
      report.error = preflight.error;
      return undefined;
    }
    report.completedChecks.push("preflight");
    const { target } = preflight;
    report.requestedModel = target.model;
    report.requestedProvider = target.provider;
    report.requestedEffort = target.effort;
    report.stage = "create";
    const created = parseCreateOutput(
      await runStar(
        [
          "create",
          "--harness",
          harness,
          "--model",
          target.model,
          ...(target.effort !== undefined ? ["--effort", target.effort] : []),
          "--workspace",
          "worktree",
          "--cwd",
          nodeCtx.repoDir,
        ],
        60_000,
      ),
    );
    const {
      sessionId,
      workspace: { worktreePath },
    } = created;
    report.sessionId = sessionId;
    report.worktreePath = worktreePath;
    assert.equal(created.summaryStatus, "created");
    assert.equal(created.lifecycle, "open");
    assert.equal(created.archiveMode, "hub");
    assert.ok(worktreePath !== undefined, "Session must have a worktree");
    report.completedChecks.push("create");

    const secretA = `LIVEA-${harness}-${randomBytes(6).toString("hex")}`;
    const secretB = `LIVEB-${harness}-${randomBytes(6).toString("hex")}`;
    const resultPath = path.join(worktreePath, "result.txt");
    await writeFile(
      path.join(worktreePath, "input.txt"),
      `${secretA}\n`,
      "utf8",
    );

    const runTurn = async (turn: "turn1" | "turn2", prompt: string) => {
      report.stage = turn;
      const sent = parseSendOutput(
        await runStar(["send", sessionId, "-p", prompt, "--detach"], 45_000),
        turn,
      );
      assert.equal(sent.sessionId, sessionId);
      report[`${turn}Id`] = sent.turnId;
      if (turn === "turn2") assert.notEqual(sent.turnId, report.turn1Id);
      const result = await waitForTurnWithInterruptGuard({
        starBinPath,
        nodeCtx,
        sessionId,
        turnId: sent.turnId,
        label: `${harness} ${turn}`,
        secrets,
        onUnconfirmedStop: preserve,
      });
      if (turn === "turn1") report.observedTargetTurn1 = result.observedTarget;
      else report.observedTargetTurn2 = result.observedTarget;
      if (result.status === "lost") await preserve();
      const check = checkLiveTurn(result, version);
      if (check.status === "UNVERIFIED") throw new Unverified(check.error);
      if (check.status === "FAIL") throw new Error(check.error);
      const status = parseSessionStatusOutput(
        await runStar(["status", sessionId]),
        turn,
      );
      assert.equal(status.session.sessionId, sessionId);
      assert.equal(status.session.workspace.worktreePath, worktreePath);
      assert.equal(status.latestTurn?.turnId, sent.turnId);
      assert.equal(status.latestTurn?.status, "completed");
      assert.ok(
        status.toolCallsCount > (report.turn1ToolsCount ?? 0),
        `${turn} must execute at least one new tool call`,
      );
      report[`${turn}ToolsCount`] = status.toolCallsCount;
      const logs = parseMilestoneLogEvents(
        await runStar(["logs", sessionId, "--tail", "100"]),
        turn,
      );
      if (turn === "turn1")
        assert.ok(logs.some((item) => item.kind === "turn.accepted"));
      await assertGitRepoUnmodified(nodeCtx.repoDir, nodeCtx.originHeadSha);
      return { result, status };
    };

    const turn1Prompt =
      `Use your file/shell tools to read input.txt in the current working directory (${worktreePath}), ` +
      `write its exact value on a single line into result.txt in the same working directory, ` +
      `and report the exact value you read from input.txt in your final response. ` +
      `Also memorize this verification code ONLY in conversation memory for my next message: ${secretB}. ` +
      `STRICT RULE FOR THIS TURN: do NOT write ${secretB} into result.txt or any file inside the working directory or git.`;

    const first = await runTurn("turn1", turn1Prompt);
    assert.equal(
      (await readFile(resultPath, "utf8")).trimEnd(),
      secretA,
      "Turn 1 must copy input.txt to result.txt",
    );
    await assertNoSecretInDirectoryTree(worktreePath, secretB);
    report.completedChecks.push("turn1");
    const turn2Prompt =
      `Continuing in the same repository working directory (${worktreePath}): without changing target or creating a new file elsewhere, ` +
      `append the exact verification code I asked you to memorize in my previous turn onto a second line at the end of result.txt. ` +
      `result.txt must end up containing the original first line followed by the memorized verification code on line 2, and confirm both lines are written in your final response.`;

    const second = await runTurn("turn2", turn2Prompt);
    const ids = assertObservedTargetContinuity({
      target,
      turn1: first.result,
      turn2: second.result,
      sessionObservedTarget: second.status.session.observedTarget,
    });
    report.nativeSessionIdTurn1 = ids.nativeSessionIdTurn1;
    report.nativeSessionIdTurn2 = ids.nativeSessionIdTurn2;
    const result = await readFile(resultPath, "utf8");
    assert.deepEqual(
      result.trimEnd().split(/\r?\n/u),
      [secretA, secretB],
      "Turn 2 must append the remembered code on a second line",
    );
    report.completedChecks.push("turn2");
    report.stage = "close";
    const receipt = parseCloseOutput(
      await runStar(["close", sessionId, "--keep-worktree"]),
      "close",
    );
    closed = true;
    assert.equal(receipt.worktreeRetained, true);
    assert.equal(await readFile(resultPath, "utf8"), result);
    await assertGitRepoUnmodified(nodeCtx.repoDir, nodeCtx.originHeadSha);
    report.worktreeFileChecks = {
      turn1ResultHasAOnly: true,
      turn1WorktreeCleanOfB: true,
      turn2ResultHasAThenB: true,
      closedKeepWorktreeIntact: true,
      originRepoUnmodified: true,
    };
    report.completedChecks.push("close");
    report.status = "PASS";
    report.stage = "completed";
    return {
      secretA,
      secretB,
      sessionId,
      worktreePath,
      report,
      turn1Id: first.result.turnId,
      turn2Id: second.result.turnId,
    };
  } catch (error) {
    report.status = error instanceof Unverified ? "UNVERIFIED" : "FAIL";
    report.error = message(error);
    if (report.sessionId !== undefined && !closed && !report.scenePreserved) {
      // Ordinary close rejects busy sessions, including an automatic continuation.
      try {
        await runStar(["close", report.sessionId, "--keep-worktree"]);
      } catch (closeError) {
        report.error += ` Could not confirm session close. ${message(closeError)}`;
        await preserve();
      }
    }
    return undefined;
  }
}

async function verifyCompletedSessions(
  sessions: readonly CompletedSession[],
  field: "hubArchiveVerified" | "offlineExportVerified",
  verify: (session: CompletedSession) => void | Promise<void>,
): Promise<void> {
  const failures: string[] = [];
  for (const session of sessions) {
    try {
      await verify(session);
      session.report[field] = true;
    } catch (error) {
      session.report[field] = false;
      failures.push(
        `${session.report.harness} (${session.sessionId}) ${message(error)}`,
      );
    }
  }
  if (failures.length > 0) throw new Error(failures.join("\n"));
}

async function verifyHubArchive(
  context: LiveContext,
  completed: readonly CompletedSession[],
): Promise<void> {
  const { clis, nodeCtx, hub, secrets } = context;
  const hubAuthArgs = ["--hub-url", hub.baseUrl, "--token", hub.readToken];
  const runStarHub = async <T>(
    args: readonly string[],
    label: string,
    parser: (raw: unknown) => T,
  ): Promise<T> => {
    const result = await runCliSubprocess(
      clis.starHub.binPath,
      [...args, ...hubAuthArgs],
      {
        cwd: clis.starHub.installDir,
        env: nodeCtx.starHubEnv,
        timeoutMs: 45_000,
        redactSecrets: secrets,
      },
    );
    assert.equal(
      result.exitCode,
      0,
      `star-hub ${label} failed: ${result.stderr || result.stdout}`,
    );
    return parseCliDataEnvelope(result.stdout, `star-hub ${label}`, parser);
  };

  const nodesResp = await runStarHub(
    ["nodes", "--node", nodeCtx.nodeId],
    "nodes",
    (raw) => hubNodesResponseSchema.parse(raw),
  );
  assert.equal(nodesResp.items[0]?.nodeId, nodeCtx.nodeId);

  const modelsResp = await runStarHub(
    ["models", "--node", nodeCtx.nodeId],
    "models",
    (raw) => hubModelsResponseSchema.parse(raw),
  );
  assert.ok(modelsResp.items.length > 0);

  const sessionsResp = await runStarHub(
    ["sessions", "--node", nodeCtx.nodeId, "--limit", "100"],
    "sessions",
    (raw) => hubSessionsResponseSchema.parse(raw),
  );

  await verifyCompletedSessions(
    completed,
    "hubArchiveVerified",
    async (info) => {
      const { harness } = info.report;
      assert.ok(
        sessionsResp.items.some((item) => item.sessionId === info.sessionId),
      );
      const sessDetail = await runStarHub(
        ["session", info.sessionId],
        `session ${harness}`,
        (raw) => hubSessionDetailResponseSchema.parse(raw),
      );
      assert.equal(
        sessDetail.turnsCount,
        2,
        `${harness}: expected 2 turns on Hub`,
      );
      const sessTurns = await runStarHub(
        ["turns", info.sessionId],
        `turns ${harness}`,
        (raw) => turnsPageResponseSchema.parse(raw),
      );
      assert.equal(
        sessTurns.items.length,
        2,
        `${harness}: expected 2 turn summaries on Hub`,
      );
      assert.ok(
        sessTurns.items.every((turn) => turn.status === "completed"),
        `${harness}: expected all Hub session turns to be 'completed', got ${sessTurns.items.map((t) => `${t.turnId}=${t.status}`).join(", ")}`,
      );
      assert.ok(
        sessDetail.toolCallsCount >= 2,
        `${harness}: expected >= 2 toolCalls on Hub session, got ${String(sessDetail.toolCallsCount)}`,
      );
      const sessTools = await runStarHub(
        ["tools", info.sessionId, "--limit", "1000"],
        `tools ${harness}`,
        (raw) => toolsPageResponseSchema.parse(raw),
      );
      assert.ok(
        sessTools.items.length >= 2,
        `${harness}: expected >= 2 tools items on Hub session, got ${String(sessTools.items.length)}`,
      );

      const t1Detail = await runStarHub(
        ["turn", info.turn1Id],
        `turn1 ${harness}`,
        (raw) => hubTurnDetailResponseSchema.parse(raw),
      );
      const t2Detail = await runStarHub(
        ["turn", info.turn2Id],
        `turn2 ${harness}`,
        (raw) => hubTurnDetailResponseSchema.parse(raw),
      );
      assert.equal(t1Detail.turn.turnId, info.turn1Id);
      assert.equal(t2Detail.turn.turnId, info.turn2Id);
      assert.equal(
        t1Detail.turn.status,
        "completed",
        `${harness}: Hub turn1 expected status 'completed', got '${t1Detail.turn.status}'`,
      );
      assert.equal(
        t2Detail.turn.status,
        "completed",
        `${harness}: Hub turn2 expected status 'completed', got '${t2Detail.turn.status}'`,
      );
      assert.ok(
        t1Detail.toolCallsCount >= 1,
        `${harness}: expected >= 1 toolCall on Hub turn1, got ${String(t1Detail.toolCallsCount)}`,
      );
      assert.ok(
        t2Detail.toolCallsCount >= 1,
        `${harness}: expected >= 1 toolCall on Hub turn2, got ${String(t2Detail.toolCallsCount)}`,
      );

      const sessTranscript = await runStarHub(
        ["transcript", info.sessionId, "--limit", "1000"],
        `transcript ${harness}`,
        (raw) => transcriptPageResponseSchema.parse(raw),
      );
      const firstPromptEntry = sessTranscript.items.find(
        (item) => item.kind === "user_prompt",
      );
      if (firstPromptEntry !== undefined) {
        const entryDetail = await runStarHub(
          ["entry", firstPromptEntry.entryId],
          `entry ${harness}`,
          (raw) => transcriptRecordSchema.parse(raw),
        );
        assert.equal(entryDetail.entryId, firstPromptEntry.entryId);
      }

      const attachmentsInSession = sessTranscript.items.filter(
        (item) => item.attachment !== undefined,
      ).length;
      Object.assign(info.report, {
        hubToolCallsCount: sessDetail.toolCallsCount,
        hubTurn1ToolCallsCount: t1Detail.toolCallsCount,
        hubTurn2ToolCallsCount: t2Detail.toolCallsCount,
        hubAttachmentsCount: attachmentsInSession,
      });
    },
  );

  const diagnosticsResp = await runStarHub(
    ["diagnostics"],
    "diagnostics",
    (raw) => hubDiagnosticsSchema.parse(raw),
  );
  assert.ok(diagnosticsResp.storage.sessionsCount >= completed.length);
  assert.ok(diagnosticsResp.storage.turnsCount >= completed.length * 2);
}

async function verifyOfflineExport(
  context: LiveContext,
  completed: readonly CompletedSession[],
) {
  const { clis, nodeCtx, hub, secrets } = context;
  const hubAuthArgs = ["--hub-url", hub.baseUrl, "--token", hub.readToken];
  const exportDir = path.join(nodeCtx.rootDir, "live-export-initial");
  const movedExportDir = path.join(nodeCtx.rootDir, "live-export-moved");
  const exportRes = await runCliSubprocess(
    clis.starHub.binPath,
    ["export", "--out", exportDir, "--node", nodeCtx.nodeId, ...hubAuthArgs],
    {
      cwd: clis.starHub.installDir,
      env: nodeCtx.starHubEnv,
      timeoutMs: 60_000,
      redactSecrets: secrets,
    },
  );
  assert.equal(exportRes.exitCode, 0, exportRes.stderr || exportRes.stdout);
  const exportSummary = parseExportSummaryOutput(
    exportRes.stdout,
    "live export",
  );

  const verifiedExport = await moveAndVerifyOfflineArchiveExport({
    exportDir,
    movedExportDir,
  });

  await verifyCompletedSessions(completed, "offlineExportVerified", (info) => {
    const { harness } = info.report;
    assert.ok(
      verifiedExport.sessionIds.includes(info.sessionId),
      "Session missing from offline export",
    );
    const sessionRecords = verifiedExport.records.filter(
      (
        record,
      ): record is Extract<
        (typeof verifiedExport.records)[number],
        { readonly recordType: "transcript_entry" }
      > =>
        record.recordType === "transcript_entry" &&
        record.sessionId === info.sessionId,
    );
    const sessionToolCalls = verifiedExport.records.filter(
      (
        record,
      ): record is Extract<
        (typeof verifiedExport.records)[number],
        { readonly recordType: "tool_call" }
      > =>
        record.recordType === "tool_call" &&
        record.sessionId === info.sessionId,
    );
    const turnSet = new Set(
      sessionRecords
        .map((record) => record.turnId)
        .filter((tid): tid is string => tid !== undefined),
    );
    assert.ok(
      turnSet.has(info.turn1Id) && turnSet.has(info.turn2Id),
      `${harness}: offline export missing turn IDs for ${info.sessionId}`,
    );
    assert.ok(
      sessionRecords.some(
        (record) =>
          record.kind === "user_prompt" && record.turnId === info.turn1Id,
      ),
      `${harness}: offline export missing Turn 1 user_prompt record`,
    );
    assert.ok(
      sessionRecords.some(
        (record) =>
          record.kind === "user_prompt" && record.turnId === info.turn2Id,
      ),
      `${harness}: offline export missing Turn 2 user_prompt record`,
    );
    const turn1ToolRecords = sessionRecords.filter(
      (record) =>
        record.kind === "tool_call" &&
        record.turnId === info.turn1Id &&
        record.toolCallId !== undefined &&
        record.toolCallId.length > 0,
    );
    const turn2ToolRecords = sessionRecords.filter(
      (record) =>
        record.kind === "tool_call" &&
        record.turnId === info.turn2Id &&
        record.toolCallId !== undefined &&
        record.toolCallId.length > 0,
    );
    assert.ok(
      turn1ToolRecords.length >= 1,
      `${harness}: offline export missing Turn 1 kind='tool_call' records with toolCallId`,
    );
    assert.ok(
      turn2ToolRecords.length >= 1,
      `${harness}: offline export missing Turn 2 kind='tool_call' records with toolCallId`,
    );
    const toolCallIdsSet = new Set(
      sessionToolCalls.map((record) => record.toolCallId),
    );
    assert.ok(
      turn1ToolRecords.some((record) => toolCallIdsSet.has(record.toolCallId!)),
      `${harness}: offline export Turn 1 tool_call records missing tool_call context record`,
    );
    assert.ok(
      turn2ToolRecords.some((record) => toolCallIdsSet.has(record.toolCallId!)),
      `${harness}: offline export Turn 2 tool_call records missing tool_call context record`,
    );
    const distinctToolCallIds = new Set(
      [...turn1ToolRecords, ...turn2ToolRecords].map(
        (record) => record.toolCallId!,
      ),
    );
    assert.ok(
      distinctToolCallIds.size >= 2,
      `${harness}: offline export expected >= 2 distinct toolCallIds across both turns, got ${String(distinctToolCallIds.size)}`,
    );
    assert.ok(
      sessionRecords.some(
        (record) =>
          record.kind === "assistant_message" && record.turnId === info.turn1Id,
      ),
      `${harness}: offline export missing Turn 1 assistant_message record`,
    );
    assert.ok(
      sessionRecords.some(
        (record) =>
          record.kind === "assistant_message" && record.turnId === info.turn2Id,
      ),
      `${harness}: offline export missing Turn 2 assistant_message record`,
    );

    assert.ok(
      sessionRecords.some(
        (record) =>
          record.turnId === info.turn1Id &&
          record.kind === "user_prompt" &&
          record.contentText?.includes(info.secretB),
      ),
      `${harness}: offline export missing Turn 1 prompt reference to secretB`,
    );
    const taskResultRecords = sessionRecords.filter(
      (record) =>
        record.kind === "tool_call" || record.kind === "assistant_message",
    );
    assert.ok(
      taskResultRecords.some((record) =>
        (record.contentText ?? "").includes(info.secretA),
      ),
      `${harness}: offline export missing task result evidence of secretA in tool_call or assistant_message records`,
    );

    Object.assign(info.report, {
      offlineExportTranscriptRecordsCount: sessionRecords.length,
      offlineExportToolCallRecordsCount:
        turn1ToolRecords.length + turn2ToolRecords.length,
      offlineExportTurn1ToolCallRecordsCount: turn1ToolRecords.length,
      offlineExportTurn2ToolCallRecordsCount: turn2ToolRecords.length,
      offlineExportDistinctToolCallIdsCount: distinctToolCallIds.size,
    });
  });

  return {
    exportSummaryRecordsCount: exportSummary.recordsCount,
    exportSummaryGapsCount: exportSummary.gapsCount,
    exportSummaryInlineAttachmentsDownloaded:
      exportSummary.inlineAttachmentsDownloaded,
    verifiedTranscriptRecordsCount: verifiedExport.recordsCount,
    verifiedGapRecordsCount: verifiedExport.gapRecordsCount,
    verifiedAttachments: verifiedExport.verifiedAttachments,
  };
}

const passed = { status: "PASS" } as const;
const noSessions = {
  status: "UNVERIFIED",
  error: "No completed sessions",
} as const;

export async function runLiveAcceptance(selection: LiveSelection) {
  const secrets = collectLiveRedactionSecrets();
  const harnesses: HarnessReport[] = [];
  const verified: {
    report: HarnessReport;
    installation: VerifiedIsolatedHarness;
  }[] = [];
  const queries = await Promise.all(
    selection.harnesses.map((harness) =>
      resolveHarnessVersionResult(harness, selection.version),
    ),
  );
  for (const query of queries) {
    const { harness, source, queriedAt } = query;
    const report: HarnessReport = {
      harness,
      source,
      queriedAt,
      requestedModel: selection.model,
      completedChecks: [],
      stage: "resolution",
      status: "UNVERIFIED",
    };
    harnesses.push(report);
    if ("error" in query) {
      report.error = query.error;
      continue;
    }
    report.completedChecks.push("resolution");
    report.expectedVersion = query.version;
    report.stage = "preparation";
    try {
      const installation = verifyIsolatedHarness(harness, process.env, {
        version: query.version,
      });
      report.actualVersion = installation.version;
      report.completedChecks.push("preparation");
      report.stage = "environment";
      verified.push({ report, installation });
    } catch (error) {
      if (
        error instanceof HarnessVersionMismatch &&
        error.actualVersion !== undefined
      ) {
        report.actualVersion = error.actualVersion;
      }
      report.error = message(error);
    }
  }

  const shared: LiveSharedChecks = {
    environment: { status: "UNVERIFIED", error: "No verified installations" },
    archiveConfirmation: noSessions,
    hubArchive: noSessions,
    offlineExport: noSessions,
    cleanup: passed,
  };
  let clis: InstalledClis | undefined;
  let images: HubImages | undefined;
  let hub: RunningHub | undefined;
  let nodeCtx: IsolatedNodeContext | undefined;
  let daemonPid: number | undefined;
  const completed: CompletedSession[] = [];
  const unconfirmedStops: UnconfirmedStopRecord[] = [];
  let preCleanupCheck: PreCleanupCheckResult | undefined;
  let preservedScene: Record<string, unknown> | undefined;
  let offlineExportDetails:
    | Awaited<ReturnType<typeof verifyOfflineExport>>
    | undefined;

  if (verified.length > 0) {
    try {
      clis = await installCliPackages("star-live-clis-");
      images = await buildHubImages();
      hub = await startIsolatedHubCompose({
        mode: "live",
        instanceName: "hubLive",
        image: images.first,
      });
      secrets.push(hub.ingestToken, hub.readToken);
      nodeCtx = await createIsolatedNodeContext({
        mode: "live",
        hub,
        verified: verified.map(({ installation }) => installation),
      });
      const { repoDir: cwd, starEnv: env } = nodeCtx;
      const starBinPath = clis.star.binPath;
      const daemon = await runCliSubprocess(starBinPath, ["daemon", "start"], {
        cwd,
        env,
        timeoutMs: 60_000,
        redactSecrets: secrets,
      });
      assert.equal(daemon.exitCode, 0, daemon.stderr || daemon.stdout);
      const snapshot = await readDoctorSnapshot({
        starBinPath,
        cwd,
        env,
        refresh: false,
        redactSecrets: secrets,
      });
      assert.ok(snapshot.diagnostics, "Expected running daemon");
      daemonPid = snapshot.diagnostics.pid;
      shared.environment = passed;

      const context = { clis, nodeCtx, hub, secrets };
      for (const { report, installation } of verified) {
        const session = await runLiveSession(
          context,
          report,
          installation.version,
          unconfirmedStops,
        );
        if (session !== undefined) completed.push(session);
      }

      if (completed.length > 0) {
        try {
          await waitForSessionsArchiveConfirmed({
            starBinPath,
            cwd,
            env,
            sessionIds: completed.map((item) => item.sessionId),
            timeoutMs: 90_000,
            redactSecrets: secrets,
          });
          shared.archiveConfirmation = passed;
        } catch (error) {
          shared.archiveConfirmation = {
            status: "FAIL",
            error: message(error),
          };
        }
      }

      if (nodeCtx.isPreserved()) {
        shared.cleanup = {
          status: "UNVERIFIED",
          error: "Session stop unconfirmed. Preserving node.",
        };
      } else {
        try {
          preCleanupCheck = await stopStarDaemonCleanly({
            starBinPath,
            cwd,
            env,
            knownPid: daemonPid,
            redactSecrets: secrets,
            expectedRetainedWorktrees: completed.map((info) => ({
              worktreePath: info.worktreePath,
              expectedFiles: [
                {
                  relativePath: "result.txt",
                  requiredSubstrings: [info.secretA, info.secretB],
                },
              ],
            })),
          });
          assert.equal(isPidAlive(daemonPid), false);
        } catch (error) {
          shared.cleanup = { status: "FAIL", error: message(error) };
          nodeCtx.setPreserveOnCleanup(true);
        }
      }

      if (completed.length > 0) {
        let restarted = false;
        try {
          const stopResult = await hub.stopGracefully(15);
          assert.equal(stopResult.status, "exited");
          assert.equal(stopResult.exitCode, 0);
          await hub.restart();
          restarted = true;
          await verifyHubArchive(context, completed);
          shared.hubArchive = passed;
        } catch (error) {
          shared.hubArchive = { status: "FAIL", error: message(error) };
        }
        if (restarted) {
          try {
            offlineExportDetails = await verifyOfflineExport(
              context,
              completed,
            );
            shared.offlineExport = passed;
          } catch (error) {
            shared.offlineExport = { status: "FAIL", error: message(error) };
          }
        } else {
          shared.offlineExport = {
            status: "UNVERIFIED",
            error: "Hub restart failed",
          };
        }
      }
    } catch (error) {
      shared.environment = { status: "UNVERIFIED", error: message(error) };
      for (const { report } of verified) {
        if (report.stage === "environment") report.error = message(error);
      }
      if (error instanceof AggregateError) {
        shared.cleanup = { status: "FAIL", error: message(error) };
      }
      if (nodeCtx !== undefined) {
        nodeCtx.setPreserveOnCleanup(true);
        shared.cleanup = {
          status: "UNVERIFIED",
          error: "Daemon stop unconfirmed. Preserving node.",
        };
      }
    } finally {
      if (hub !== undefined && liveStatus(harnesses, shared) !== "PASS") {
        const diagnostics = await hub
          .captureDiagnostics("Live acceptance incomplete")
          .catch(() => "");
        if (diagnostics)
          process.stderr.write(`${redactLiveText(diagnostics, secrets)}\n`);
      }
      if (nodeCtx?.isPreserved() && clis !== undefined) {
        preservedScene = {
          preservedRootDir: nodeCtx.rootDir,
          daemonPid: daemonPid ?? null,
          daemonPidAlive: daemonPid !== undefined && isPidAlive(daemonPid),
          unconfirmedStops,
          latestDiagnosticSnapshot:
            await captureManagedProcessDiagnosticSnapshot({
              starBinPath: clis.star.binPath,
              nodeCtx,
              secrets,
            }),
        };
      }
      for (const resource of [nodeCtx, hub, images, clis]) {
        try {
          await resource?.cleanup();
        } catch (error) {
          const previous =
            shared.cleanup.status === "PASS" ? "" : shared.cleanup.error + " ";
          shared.cleanup = { status: "FAIL", error: previous + message(error) };
        }
      }
    }
  }

  const overallStatus = liveStatus(harnesses, shared);
  const report = {
    generatedAt: new Date().toISOString(),
    overallStatus,
    selection,
    harnesses,
    shared,
    preCleanupCheck,
    preservedScene,
    offlineExportDetails,
    artifacts: {
      hubImageTag: hub?.imageTag ?? images?.first.tag,
      hubImageId: hub?.hubImageId,
      hubPlatformManifestDigest: hub?.platformManifestDigest,
      hubPlatform: images?.first.platform,
      hubObservedNodeArch: hub?.nodeArch,
      hubProductVersion: images?.first.version,
      starTarball: clis?.star.artifact,
      starHubTarball: clis?.starHub.artifact,
    },
  };
  const serializedReport = JSON.stringify(
    report,
    (_key, value: unknown) =>
      typeof value === "string" ? redactLiveText(value, secrets) : value,
    2,
  );
  return { status: overallStatus, serializedReport: `${serializedReport}\n` };
}
