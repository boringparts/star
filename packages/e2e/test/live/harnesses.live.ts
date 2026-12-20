import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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
  type CatalogModel,
  type DaemonDiagnostics,
  type ObservedTarget,
  type Turn,
} from "@star/protocol";
import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import {
  ALL_VERIFICATION_HARNESSES,
  verifyAllIsolatedPinnedHarnesses,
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
  parseDoctorOutput,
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
import { moveAndVerifyOfflineExport } from "../support/verify-export.ts";

type LivePathKey =
  | "codex"
  | "agy"
  | "mcode"
  | "opencode-go"
  | "opencode-minimax-cn";

type LivePathTarget = {
  readonly pathKey: LivePathKey;
  readonly slug: string;
  readonly harness: "codex" | "agy" | "mcode" | "opencode";
  readonly model: string;
  readonly provider?: string | undefined;
  readonly effort?: string | undefined;
};

type ManagedProcessDiagnosticSnapshot = {
  readonly capturedAt: string;
  readonly daemonPid?: number | undefined;
  readonly managedProcesses: DaemonDiagnostics["workerPool"]["managedProcesses"];
  readonly error?: string | undefined;
};

type UnconfirmedStopRecord = {
  readonly pathKey: LivePathKey;
  readonly sessionId: string;
  readonly turnId: string;
  readonly worktreePath?: string | undefined;
  readonly snapshot: ManagedProcessDiagnosticSnapshot;
};

type LivePathReport = {
  readonly pathKey: LivePathKey;
  readonly harness: string;
  readonly requestedProvider?: string | undefined;
  readonly requestedModel?: string | undefined;
  readonly requestedEffort?: string | undefined;
  readonly matchedOpenCodeBaseModel?: boolean | undefined;
  readonly status: "PASS" | "FAIL" | "NOT_RUN";
  readonly sessionId?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly turn1Id?: string | undefined;
  readonly turn2Id?: string | undefined;
  readonly nativeSessionIdTurn1?: string | undefined;
  readonly nativeSessionIdTurn2?: string | undefined;
  readonly observedTargetTurn1?: ObservedTarget | undefined;
  readonly observedTargetTurn2?: ObservedTarget | undefined;
  readonly turn1ToolsCount?: number | undefined;
  readonly turn2ToolsCount?: number | undefined;
  readonly worktreeFileChecks?:
    | {
        readonly turn1ResultHasAOnly: boolean;
        readonly turn1WorktreeCleanOfB: boolean;
        readonly turn2ResultHasAThenB: boolean;
        readonly closedKeepWorktreeIntact: boolean;
        readonly originRepoUnmodified: boolean;
      }
    | undefined;
  readonly hubArchiveVerified?: boolean | undefined;
  readonly hubToolCallsCount?: number | undefined;
  readonly hubTurn1ToolCallsCount?: number | undefined;
  readonly hubTurn2ToolCallsCount?: number | undefined;
  readonly hubAttachmentsCount?: number | undefined;
  readonly offlineExportVerified?: boolean | undefined;
  readonly offlineExportTranscriptRecordsCount?: number | undefined;
  readonly offlineExportToolCallRecordsCount?: number | undefined;
  readonly offlineExportTurn1ToolCallRecordsCount?: number | undefined;
  readonly offlineExportTurn2ToolCallRecordsCount?: number | undefined;
  readonly offlineExportDistinctToolCallIdsCount?: number | undefined;
  readonly scenePreservedOnTimeout?: boolean | undefined;
  readonly error?: string | undefined;
};

const LIVE_REPORT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "test-results",
  "live-report.json",
);

const LIVE_PATH_ORDER: readonly LivePathKey[] = [
  "codex",
  "agy",
  "mcode",
  "opencode-go",
  "opencode-minimax-cn",
];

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

function collectLiveRedactionSecrets(hub: RunningHub): string[] {
  const secretSet = new Set<string>([hub.ingestToken, hub.readToken]);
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

function pickPreferredEffort(model: CatalogModel): string | undefined {
  if (model.defaultEffort !== undefined) {
    return model.defaultEffort;
  }
  if (model.supportedEfforts.includes("medium")) {
    return "medium";
  }
  return model.supportedEfforts[0];
}

function stripProviderPrefix(
  modelName: string,
  provider: string | undefined,
): string {
  if (provider !== undefined && modelName.startsWith(`${provider}/`)) {
    return modelName.slice(provider.length + 1).toLowerCase();
  }
  const slashIdx = modelName.indexOf("/");
  return (
    slashIdx >= 0 ? modelName.slice(slashIdx + 1) : modelName
  ).toLowerCase();
}

function selectSingleProviderModel(
  models: readonly CatalogModel[],
  harness: "codex" | "agy" | "mcode",
): CatalogModel {
  const candidates = models.filter(
    (item) => item.harness === harness && item.enabled,
  );
  const selected =
    candidates.find((item) => item.defaultEffort !== undefined) ??
    candidates[0];
  assert.ok(
    selected !== undefined,
    `No enabled model found in live catalog for harness '${harness}'`,
  );
  return selected;
}

function selectOpenCodePair(models: readonly CatalogModel[]): {
  readonly goModel: CatalogModel;
  readonly cnModel: CatalogModel;
  readonly matchedSameBaseModel: boolean;
} {
  const goModels = models.filter(
    (item) =>
      item.harness === "opencode" &&
      item.enabled &&
      item.provider === "opencode-go",
  );
  const cnModels = models.filter(
    (item) =>
      item.harness === "opencode" &&
      item.enabled &&
      item.provider === "minimax-cn-coding-plan",
  );
  assert.ok(
    goModels.length > 0,
    "No enabled model found in live catalog for opencode provider 'opencode-go'",
  );
  assert.ok(
    cnModels.length > 0,
    "No enabled model found in live catalog for opencode provider 'minimax-cn-coding-plan'",
  );

  for (const goModel of goModels) {
    const goBase = stripProviderPrefix(goModel.model, goModel.provider);
    const matchingCn = cnModels.find(
      (cnModel) =>
        stripProviderPrefix(cnModel.model, cnModel.provider) === goBase,
    );
    if (matchingCn !== undefined) {
      return { goModel, cnModel: matchingCn, matchedSameBaseModel: true };
    }
  }

  return {
    goModel: goModels[0]!,
    cnModel: cnModels[0]!,
    matchedSameBaseModel: false,
  };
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
  readonly target: LivePathTarget;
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
    `${target.pathKey}: Turn 1 missing turn1.observedTarget.nativeSessionId`,
  );
  assert.ok(
    native2 !== undefined && native2.length > 0,
    `${target.pathKey}: Turn 2 missing turn2.observedTarget.nativeSessionId`,
  );
  assert.equal(
    native2,
    native1,
    `${target.pathKey}: nativeSessionId drifted across turns (${native1} -> ${native2})`,
  );
  if (sessionObservedTarget?.nativeSessionId !== undefined) {
    assert.equal(
      sessionObservedTarget.nativeSessionId,
      native1,
      `${target.pathKey}: session.observedTarget.nativeSessionId mismatched turn nativeSessionId (${sessionObservedTarget.nativeSessionId} != ${native1})`,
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
        `${target.pathKey} ${turnLabel}: observed provider '${obs.provider}' switched away from '${target.provider}'`,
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
        `${target.pathKey} ${turnLabel}: observed model '${obs.model}' drifted from requested '${target.model}'`,
      );
    }
    if (target.effort !== undefined && obs.effort !== undefined) {
      assert.equal(
        obs.effort,
        target.effort,
        `${target.pathKey} ${turnLabel}: observed effort '${obs.effort}' drifted from requested '${target.effort}'`,
      );
    }
  }

  if (obs1?.provider !== undefined && obs2?.provider !== undefined) {
    assert.equal(
      obs2.provider,
      obs1.provider,
      `${target.pathKey}: provider changed between Turn 1 and Turn 2`,
    );
  }
  if (obs1?.model !== undefined && obs2?.model !== undefined) {
    assert.equal(
      obs2.model,
      obs1.model,
      `${target.pathKey}: model changed between Turn 1 and Turn 2`,
    );
  }
  if (obs1?.effort !== undefined && obs2?.effort !== undefined) {
    assert.equal(
      obs2.effort,
      obs1.effort,
      `${target.pathKey}: effort changed between Turn 1 and Turn 2`,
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
  readonly onUnconfirmedStop?: (
    snapshot: ManagedProcessDiagnosticSnapshot,
  ) => void;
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
      assert.equal(
        turn.status,
        "completed",
        `${options.label} ended with status '${turn.status}': ${turn.error?.message ?? "no detail"}`,
      );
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
        st === "interrupted" ||
        st === "completed" ||
        st === "failed" ||
        st === "lost"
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
    options.nodeCtx.setPreserveOnCleanup(true);
    const snapshot = await captureManagedProcessDiagnosticSnapshot({
      starBinPath: options.starBinPath,
      nodeCtx: options.nodeCtx,
      secrets: options.secrets,
    });
    options.onUnconfirmedStop?.(snapshot);
    throw new Error(
      `${options.label} timed out (interrupt=${interruptStatus}) and stop was NOT confirmed; preserving scene at ${options.nodeCtx.rootDir}`,
    );
  }

  throw new Error(
    `${options.label} did not finish within ${String(PER_TURN_WAIT_TIMEOUT_MS)}ms; interrupted cleanly (interrupt=${interruptStatus}): ${waitRes.stderr || waitRes.stdout}`,
  );
}

void test("Live four-harness five-path release acceptance: Docker Hub + standalone CLIs + persistence", async () => {
  const reportByPath = new Map<LivePathKey, LivePathReport>(
    LIVE_PATH_ORDER.map((pathKey) => [
      pathKey,
      {
        pathKey,
        harness:
          pathKey === "opencode-go" || pathKey === "opencode-minimax-cn"
            ? "opencode"
            : pathKey,
        status: "NOT_RUN",
      },
    ]),
  );

  let clis: InstalledClis | undefined;
  let images: HubImages | undefined;
  let hub: RunningHub | undefined;
  let nodeCtx: IsolatedNodeContext | undefined;
  let daemonPid: number | undefined;
  let secrets: string[] = [];
  const harnessVersions: Record<string, string> = {};
  const unconfirmedStops: UnconfirmedStopRecord[] = [];
  let preCleanupCheck: PreCleanupCheckResult | undefined;
  let preservedScene:
    | {
        readonly preservedRootDir: string;
        readonly daemonPid: number | null;
        readonly daemonPidAlive: boolean;
        readonly unconfirmedWorktreePaths: readonly string[];
        readonly unconfirmedStops: readonly UnconfirmedStopRecord[];
        readonly latestDiagnosticSnapshot: ManagedProcessDiagnosticSnapshot;
      }
    | undefined;
  let hubArchiveVerified = false;
  let offlineExportVerified = false;
  let offlineExportDetails: Record<string, unknown> | undefined;
  let fatalErrorMessage: string | undefined;

  try {
    // Preflight isolated pinned harnesses before packing CLIs or building Docker images.
    const verifiedHarnesses = verifyAllIsolatedPinnedHarnesses(process.env);
    for (const harnessName of ALL_VERIFICATION_HARNESSES) {
      harnessVersions[harnessName] = verifiedHarnesses[harnessName].version;
    }

    clis = await installCliPackages("star-live-clis-");
    images = await buildHubImages();
    hub = await startIsolatedHubCompose({
      mode: "live",
      instanceName: "hubLive",
      image: images.first,
    });
    nodeCtx = await createIsolatedNodeContext({ mode: "live", hub });
    secrets = collectLiveRedactionSecrets(hub);

    // 1. Preflight: verify all four pinned live harnesses via daemon doctor and dynamically select five targets.
    const doctorRes = await runCliSubprocess(clis.star.binPath, ["doctor"], {
      cwd: nodeCtx.repoDir,
      env: nodeCtx.starEnv,
      timeoutMs: 90_000,
      redactSecrets: secrets,
    });
    assert.equal(doctorRes.exitCode, 0, doctorRes.stderr || doctorRes.stdout);
    const doctorData = parseDoctorOutput(doctorRes.stdout);
    assert.equal(doctorData.ok, true, "star doctor reported ok=false");
    const liveDiagnostics = doctorData.diagnostics;
    assert.ok(
      liveDiagnostics !== undefined,
      "Expected running daemon diagnostics in live preflight star doctor",
    );
    daemonPid = liveDiagnostics.pid;

    for (const harnessName of ["codex", "agy", "mcode", "opencode"] as const) {
      const health: DaemonDiagnostics["harnesses"][number] | undefined =
        liveDiagnostics.harnesses.find((item) => item.harness === harnessName);
      assert.equal(
        health?.status,
        "ready",
        `Live harness '${harnessName}' not ready: ${JSON.stringify(health)}`,
      );
      const pinnedVersion = pinnedHarnessVersions[harnessName].version;
      assert.equal(
        health?.version,
        pinnedVersion,
        `Live harness '${harnessName}' version '${String(health?.version)}' != pinned '${pinnedVersion}'`,
      );
      harnessVersions[harnessName] = health.version;
    }

    const modelsRes = await runCliSubprocess(
      clis.star.binPath,
      ["models", "--refresh"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        timeoutMs: 120_000,
        redactSecrets: secrets,
      },
    );
    assert.equal(modelsRes.exitCode, 0, modelsRes.stderr || modelsRes.stdout);
    const modelsData = parseModelsOutput(modelsRes.stdout);
    assert.equal(modelsData.archiveMode, "hub");

    const codexModel = selectSingleProviderModel(modelsData.models, "codex");
    const agyModel = selectSingleProviderModel(modelsData.models, "agy");
    const mcodeModel = selectSingleProviderModel(modelsData.models, "mcode");
    const { goModel, cnModel, matchedSameBaseModel } = selectOpenCodePair(
      modelsData.models,
    );

    const targets: readonly LivePathTarget[] = [
      {
        pathKey: "codex",
        slug: "codex",
        harness: "codex",
        model: codexModel.model,
        provider: codexModel.provider,
        effort: pickPreferredEffort(codexModel),
      },
      {
        pathKey: "agy",
        slug: "agy",
        harness: "agy",
        model: agyModel.model,
        provider: agyModel.provider,
        effort: pickPreferredEffort(agyModel),
      },
      {
        pathKey: "mcode",
        slug: "mcode",
        harness: "mcode",
        model: mcodeModel.model,
        provider: mcodeModel.provider,
        effort: pickPreferredEffort(mcodeModel),
      },
      {
        pathKey: "opencode-go",
        slug: "opencodego",
        harness: "opencode",
        model: goModel.model,
        provider: goModel.provider,
        effort: pickPreferredEffort(goModel),
      },
      {
        pathKey: "opencode-minimax-cn",
        slug: "opencodecn",
        harness: "opencode",
        model: cnModel.model,
        provider: cnModel.provider,
        effort: pickPreferredEffort(cnModel),
      },
    ];

    const secretBytesByPath = new Map<
      LivePathKey,
      {
        readonly secretA: string;
        readonly secretB: string;
        readonly sessionId: string;
        readonly worktreePath: string;
        readonly turn1Id: string;
        readonly turn2Id: string;
      }
    >();

    // 2. Execute each of the five live paths sequentially (1 session, 2 turns per path).
    for (const target of targets) {
      let currentSessionId: string | undefined;
      let currentWorktreePath: string | undefined;
      let currentTurn1Id: string | undefined;
      let currentTurn2Id: string | undefined;
      let turn1Observed: ObservedTarget | undefined;
      let turn2Observed: ObservedTarget | undefined;
      let nativeIds:
        | {
            readonly nativeSessionIdTurn1: string;
            readonly nativeSessionIdTurn2: string;
          }
        | undefined;
      let turn1ToolsCount: number | undefined;
      let turn2ToolsCount: number | undefined;
      let targetUnconfirmedStop = false;

      try {
        const secretA = `LIVEA-${target.slug}-${randomBytes(6).toString("hex")}`;
        const secretB = `LIVEB-${target.slug}-${randomBytes(6).toString("hex")}`;

        const createArgs = [
          "create",
          "--harness",
          target.harness,
          "--model",
          target.model,
          ...(target.effort !== undefined ? ["--effort", target.effort] : []),
          "--workspace",
          "worktree",
          "--cwd",
          nodeCtx.repoDir,
        ];
        const createRes = await runCliSubprocess(
          clis.star.binPath,
          createArgs,
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 60_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(
          createRes.exitCode,
          0,
          `${target.pathKey} create failed: ${createRes.stderr || createRes.stdout}`,
        );
        const created = parseCreateOutput(createRes.stdout);
        assert.equal(created.summaryStatus, "created");
        assert.equal(created.lifecycle, "open");
        assert.equal(created.archiveMode, "hub");
        assert.ok(
          created.workspace.worktreePath !== undefined,
          `${target.pathKey}: create did not provision a worktreePath`,
        );

        currentSessionId = created.sessionId;
        currentWorktreePath = created.workspace.worktreePath;

        await writeFile(
          path.join(currentWorktreePath, "input.txt"),
          `${secretA}\n`,
          "utf8",
        );

        // Turn 1: copy A from input.txt -> result.txt, remember B in context ONLY (do not write B anywhere).
        const turn1Prompt =
          `Use your file/shell tools to read input.txt in the current working directory (${currentWorktreePath}), ` +
          `write its exact value on a single line into result.txt in the same working directory, ` +
          `and report the exact value you read from input.txt in your final response. ` +
          `Also memorize this verification code ONLY in conversation memory for my next message: ${secretB}. ` +
          `STRICT RULE FOR THIS TURN: do NOT write ${secretB} into result.txt or any file inside the working directory or git.`;

        const send1Res = await runCliSubprocess(
          clis.star.binPath,
          ["send", currentSessionId, "-p", turn1Prompt, "--detach"],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 45_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(
          send1Res.exitCode,
          0,
          `${target.pathKey} turn1 send failed: ${send1Res.stderr || send1Res.stdout}`,
        );
        const sent1 = parseSendOutput(
          send1Res.stdout,
          `${target.pathKey} send1`,
        );
        currentTurn1Id = sent1.turnId;

        const turn1Result = await waitForTurnWithInterruptGuard({
          starBinPath: clis.star.binPath,
          nodeCtx,
          sessionId: currentSessionId,
          turnId: currentTurn1Id,
          label: `${target.pathKey} turn1`,
          secrets,
          onUnconfirmedStop: (snapshot) => {
            targetUnconfirmedStop = true;
            unconfirmedStops.push({
              pathKey: target.pathKey,
              sessionId: currentSessionId!,
              turnId: currentTurn1Id!,
              worktreePath: currentWorktreePath,
              snapshot,
            });
          },
        });
        assert.equal(
          turn1Result.status,
          "completed",
          `${target.pathKey} turn1 expected status 'completed', got '${turn1Result.status}'`,
        );
        turn1Observed = turn1Result.observedTarget;

        const status1Res = await runCliSubprocess(
          clis.star.binPath,
          ["status", currentSessionId],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 25_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(status1Res.exitCode, 0, status1Res.stderr);
        const status1 = parseSessionStatusOutput(
          status1Res.stdout,
          `${target.pathKey} status1`,
        );
        assert.equal(
          status1.latestTurn?.turnId,
          currentTurn1Id,
          `${target.pathKey}: status1 latestTurn mismatch`,
        );
        assert.equal(
          status1.latestTurn?.status,
          "completed",
          `${target.pathKey}: status1 latestTurn expected 'completed', got '${status1.latestTurn?.status ?? "missing"}'`,
        );
        assert.ok(
          status1.toolCallsCount >= 1,
          `${target.pathKey}: expected status1.toolCallsCount >= 1 after Turn 1, got ${String(status1.toolCallsCount)}`,
        );
        turn1ToolsCount = status1.toolCallsCount;

        const logs1Res = await runCliSubprocess(
          clis.star.binPath,
          ["logs", currentSessionId, "--tail", "60"],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 25_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(logs1Res.exitCode, 0, logs1Res.stderr);
        const milestones1 = parseMilestoneLogEvents(
          logs1Res.stdout,
          `${target.pathKey} logs1`,
        );
        assert.ok(milestones1.some((item) => item.kind === "turn.accepted"));

        const resultTurn1 = await readFile(
          path.join(currentWorktreePath, "result.txt"),
          "utf8",
        );
        assert.ok(
          resultTurn1.includes(secretA),
          `${target.pathKey}: Turn 1 result.txt did not contain '${secretA}', got:\n${resultTurn1}`,
        );
        assert.equal(
          resultTurn1.includes(secretB),
          false,
          `${target.pathKey}: Turn 1 result.txt leaked secret B '${secretB}'`,
        );
        await assertNoSecretInDirectoryTree(currentWorktreePath, secretB);
        await assertGitRepoUnmodified(nodeCtx.repoDir, nodeCtx.originHeadSha);

        // Turn 2: same session, append remembered B WITHOUT re-sending B in the prompt.
        const turn2Prompt =
          `Continuing in the same repository working directory (${currentWorktreePath}): without changing target or creating a new file elsewhere, ` +
          `append the exact verification code I asked you to memorize in my previous turn onto a second line at the end of result.txt. ` +
          `result.txt must end up containing the original first line followed by the memorized verification code on line 2, and confirm both lines are written in your final response.`;

        const send2Res = await runCliSubprocess(
          clis.star.binPath,
          ["send", currentSessionId, "-p", turn2Prompt, "--detach"],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 45_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(
          send2Res.exitCode,
          0,
          `${target.pathKey} turn2 send failed: ${send2Res.stderr || send2Res.stdout}`,
        );
        const sent2 = parseSendOutput(
          send2Res.stdout,
          `${target.pathKey} send2`,
        );
        assert.equal(sent2.sessionId, currentSessionId);
        currentTurn2Id = sent2.turnId;
        assert.notEqual(currentTurn2Id, currentTurn1Id);

        const turn2Result = await waitForTurnWithInterruptGuard({
          starBinPath: clis.star.binPath,
          nodeCtx,
          sessionId: currentSessionId,
          turnId: currentTurn2Id,
          label: `${target.pathKey} turn2`,
          secrets,
          onUnconfirmedStop: (snapshot) => {
            targetUnconfirmedStop = true;
            unconfirmedStops.push({
              pathKey: target.pathKey,
              sessionId: currentSessionId!,
              turnId: currentTurn2Id!,
              worktreePath: currentWorktreePath,
              snapshot,
            });
          },
        });
        assert.equal(
          turn2Result.status,
          "completed",
          `${target.pathKey} turn2 expected status 'completed', got '${turn2Result.status}'`,
        );
        turn2Observed = turn2Result.observedTarget;

        const status2Res = await runCliSubprocess(
          clis.star.binPath,
          ["status", currentSessionId],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 25_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(status2Res.exitCode, 0, status2Res.stderr);
        const status2 = parseSessionStatusOutput(
          status2Res.stdout,
          `${target.pathKey} status2`,
        );
        assert.equal(status2.session.sessionId, currentSessionId);
        assert.equal(
          status2.session.workspace.worktreePath,
          currentWorktreePath,
        );
        assert.equal(
          status2.latestTurn?.turnId,
          currentTurn2Id,
          `${target.pathKey}: status2 latestTurn mismatch`,
        );
        assert.equal(
          status2.latestTurn?.status,
          "completed",
          `${target.pathKey}: status2 latestTurn expected 'completed', got '${status2.latestTurn?.status ?? "missing"}'`,
        );
        assert.ok(
          status2.toolCallsCount >= 1,
          `${target.pathKey}: expected status2.toolCallsCount >= 1, got ${String(status2.toolCallsCount)}`,
        );
        assert.ok(
          status2.toolCallsCount > turn1ToolsCount,
          `${target.pathKey}: expected Turn 2 to execute at least one additional tool call (afterTurn1=${String(turn1ToolsCount)}, afterTurn2=${String(status2.toolCallsCount)})`,
        );
        turn2ToolsCount = status2.toolCallsCount;

        const logs2Res = await runCliSubprocess(
          clis.star.binPath,
          ["logs", currentSessionId, "--tail", "100"],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 25_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(logs2Res.exitCode, 0, logs2Res.stderr);
        parseMilestoneLogEvents(logs2Res.stdout, `${target.pathKey} logs2`);

        nativeIds = assertObservedTargetContinuity({
          target,
          turn1: turn1Result,
          turn2: turn2Result,
          sessionObservedTarget: status2.session.observedTarget,
        });

        const resultTurn2 = await readFile(
          path.join(currentWorktreePath, "result.txt"),
          "utf8",
        );
        const posA = resultTurn2.indexOf(secretA);
        const posB = resultTurn2.indexOf(secretB);
        assert.ok(
          posA >= 0 && posB > posA,
          `${target.pathKey}: Turn 2 result.txt must contain A then B, got:\n${resultTurn2}`,
        );
        await assertGitRepoUnmodified(nodeCtx.repoDir, nodeCtx.originHeadSha);

        const closeRes = await runCliSubprocess(
          clis.star.binPath,
          ["close", currentSessionId, "--keep-worktree"],
          {
            cwd: nodeCtx.repoDir,
            env: nodeCtx.starEnv,
            timeoutMs: 25_000,
            redactSecrets: secrets,
          },
        );
        assert.equal(closeRes.exitCode, 0, closeRes.stderr);
        const closed = parseCloseOutput(
          closeRes.stdout,
          `${target.pathKey} close`,
        );
        assert.equal(closed.worktreeRetained, true);

        const resultAfterClose = await readFile(
          path.join(currentWorktreePath, "result.txt"),
          "utf8",
        );
        assert.ok(
          resultAfterClose.includes(secretA) &&
            resultAfterClose.includes(secretB),
        );

        secretBytesByPath.set(target.pathKey, {
          secretA,
          secretB,
          sessionId: currentSessionId,
          worktreePath: currentWorktreePath,
          turn1Id: currentTurn1Id,
          turn2Id: currentTurn2Id,
        });

        reportByPath.set(target.pathKey, {
          pathKey: target.pathKey,
          harness: target.harness,
          requestedProvider: target.provider,
          requestedModel: target.model,
          requestedEffort: target.effort,
          ...(target.harness === "opencode"
            ? { matchedOpenCodeBaseModel: matchedSameBaseModel }
            : {}),
          status: "PASS",
          sessionId: currentSessionId,
          worktreePath: currentWorktreePath,
          turn1Id: currentTurn1Id,
          turn2Id: currentTurn2Id,
          nativeSessionIdTurn1: nativeIds.nativeSessionIdTurn1,
          nativeSessionIdTurn2: nativeIds.nativeSessionIdTurn2,
          observedTargetTurn1: turn1Observed,
          observedTargetTurn2: turn2Observed,
          turn1ToolsCount,
          turn2ToolsCount,
          worktreeFileChecks: {
            turn1ResultHasAOnly: true,
            turn1WorktreeCleanOfB: true,
            turn2ResultHasAThenB: true,
            closedKeepWorktreeIntact: true,
            originRepoUnmodified: true,
          },
          hubArchiveVerified: false,
          offlineExportVerified: false,
        });
      } catch (error) {
        reportByPath.set(target.pathKey, {
          pathKey: target.pathKey,
          harness: target.harness,
          requestedProvider: target.provider,
          requestedModel: target.model,
          requestedEffort: target.effort,
          ...(target.harness === "opencode"
            ? { matchedOpenCodeBaseModel: matchedSameBaseModel }
            : {}),
          status: "FAIL",
          sessionId: currentSessionId,
          worktreePath: currentWorktreePath,
          turn1Id: currentTurn1Id,
          turn2Id: currentTurn2Id,
          nativeSessionIdTurn1: nativeIds?.nativeSessionIdTurn1,
          nativeSessionIdTurn2: nativeIds?.nativeSessionIdTurn2,
          observedTargetTurn1: turn1Observed,
          observedTargetTurn2: turn2Observed,
          turn1ToolsCount,
          turn2ToolsCount,
          scenePreservedOnTimeout: targetUnconfirmedStop,
          error: redactSecretsFromText(
            error instanceof Error ? error.message : String(error),
            secrets,
          ),
        });
      }
    }

    // 3. For all completed sessions, wait Hub confirm -> pre-cleanup check & stop daemon (unless preserved) -> restart Hub container -> query & export strictly via star-hub.
    const completedPaths = [...secretBytesByPath.entries()];
    if (completedPaths.length > 0) {
      await waitForSessionsArchiveConfirmed({
        starBinPath: clis.star.binPath,
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        sessionIds: completedPaths.map(([, info]) => info.sessionId),
        timeoutMs: 90_000,
        redactSecrets: secrets,
      });

      // Preserve the live node scene untouched if any path left an unconfirmed-stop turn.
      if (!nodeCtx.isPreserved()) {
        preCleanupCheck = await stopStarDaemonCleanly({
          starBinPath: clis.star.binPath,
          cwd: nodeCtx.repoDir,
          env: nodeCtx.starEnv,
          knownPid: daemonPid,
          expectedRetainedWorktrees: completedPaths.map(([, info]) => ({
            worktreePath: info.worktreePath,
            expectedFiles: [
              {
                relativePath: "result.txt",
                requiredSubstrings: [info.secretA, info.secretB],
              },
            ],
          })),
          redactSecrets: secrets,
        });
        assert.equal(preCleanupCheck.gcOk, true);
        assert.equal(preCleanupCheck.keptWorktreesVerifiedOnDisk, true);
        assert.equal(preCleanupCheck.evictedPidsDead, true);
        assert.equal(preCleanupCheck.managedProcessesAfterGc, 0);
        assert.equal(isPidAlive(daemonPid), false);
      }

      const stopResult = await hub.stopGracefully(15);
      assert.equal(stopResult.status, "exited");
      assert.equal(stopResult.exitCode, 0);
      await hub.restart();

      const hubAuthArgs = ["--hub-url", hub.baseUrl, "--token", hub.readToken];
      const runStarHub = async <T>(
        args: readonly string[],
        label: string,
        parser: (raw: unknown) => T,
      ): Promise<T> => {
        const result = await runCliSubprocess(
          clis!.starHub.binPath,
          [...args, ...hubAuthArgs],
          {
            cwd: clis!.starHub.installDir,
            env: nodeCtx!.starHubEnv,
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
      assert.ok(sessionsResp.items.length >= completedPaths.length);

      for (const [pathKey, info] of completedPaths) {
        const sessDetail = await runStarHub(
          ["session", info.sessionId],
          `session ${pathKey}`,
          (raw) => hubSessionDetailResponseSchema.parse(raw),
        );
        assert.equal(
          sessDetail.turnsCount,
          2,
          `${pathKey}: expected 2 turns on Hub`,
        );
        const sessTurns = await runStarHub(
          ["turns", info.sessionId],
          `turns ${pathKey}`,
          (raw) => turnsPageResponseSchema.parse(raw),
        );
        assert.equal(
          sessTurns.items.length,
          2,
          `${pathKey}: expected 2 turn summaries on Hub`,
        );
        assert.ok(
          sessTurns.items.every((turn) => turn.status === "completed"),
          `${pathKey}: expected all Hub session turns to be 'completed', got ${sessTurns.items.map((t) => `${t.turnId}=${t.status}`).join(", ")}`,
        );
        assert.ok(
          sessDetail.toolCallsCount >= 2,
          `${pathKey}: expected >= 2 toolCalls on Hub session, got ${String(sessDetail.toolCallsCount)}`,
        );
        const sessTools = await runStarHub(
          ["tools", info.sessionId, "--limit", "1000"],
          `tools ${pathKey}`,
          (raw) => toolsPageResponseSchema.parse(raw),
        );
        assert.ok(
          sessTools.items.length >= 2,
          `${pathKey}: expected >= 2 tools items on Hub session, got ${String(sessTools.items.length)}`,
        );

        const t1Detail = await runStarHub(
          ["turn", info.turn1Id],
          `turn1 ${pathKey}`,
          (raw) => hubTurnDetailResponseSchema.parse(raw),
        );
        const t2Detail = await runStarHub(
          ["turn", info.turn2Id],
          `turn2 ${pathKey}`,
          (raw) => hubTurnDetailResponseSchema.parse(raw),
        );
        assert.equal(t1Detail.turn.turnId, info.turn1Id);
        assert.equal(t2Detail.turn.turnId, info.turn2Id);
        assert.equal(
          t1Detail.turn.status,
          "completed",
          `${pathKey}: Hub turn1 expected status 'completed', got '${t1Detail.turn.status}'`,
        );
        assert.equal(
          t2Detail.turn.status,
          "completed",
          `${pathKey}: Hub turn2 expected status 'completed', got '${t2Detail.turn.status}'`,
        );
        assert.ok(
          t1Detail.toolCallsCount >= 1,
          `${pathKey}: expected >= 1 toolCall on Hub turn1, got ${String(t1Detail.toolCallsCount)}`,
        );
        assert.ok(
          t2Detail.toolCallsCount >= 1,
          `${pathKey}: expected >= 1 toolCall on Hub turn2, got ${String(t2Detail.toolCallsCount)}`,
        );

        const sessTranscript = await runStarHub(
          ["transcript", info.sessionId, "--limit", "1000"],
          `transcript ${pathKey}`,
          (raw) => transcriptPageResponseSchema.parse(raw),
        );
        const firstPromptEntry = sessTranscript.items.find(
          (item) => item.kind === "user_prompt",
        );
        if (firstPromptEntry !== undefined) {
          const entryDetail = await runStarHub(
            ["entry", firstPromptEntry.entryId],
            `entry ${pathKey}`,
            (raw) => transcriptRecordSchema.parse(raw),
          );
          assert.equal(entryDetail.entryId, firstPromptEntry.entryId);
        }

        const attachmentsInSession = sessTranscript.items.filter(
          (item) => item.attachment !== undefined,
        ).length;
        const existing = reportByPath.get(pathKey)!;
        reportByPath.set(pathKey, {
          ...existing,
          hubArchiveVerified: true,
          hubToolCallsCount: sessDetail.toolCallsCount,
          hubTurn1ToolCallsCount: t1Detail.toolCallsCount,
          hubTurn2ToolCallsCount: t2Detail.toolCallsCount,
          hubAttachmentsCount: attachmentsInSession,
        });
      }

      const diagnosticsResp = await runStarHub(
        ["diagnostics"],
        "diagnostics",
        (raw) => hubDiagnosticsSchema.parse(raw),
      );
      assert.ok(diagnosticsResp.storage.sessionsCount >= completedPaths.length);
      assert.ok(
        diagnosticsResp.storage.turnsCount >= completedPaths.length * 2,
      );

      // Export & relocate bundle and verify all sessions, turns, tools, gaps, and attachments offline.
      const exportDir = path.join(nodeCtx.rootDir, "live-export-initial");
      const movedExportDir = path.join(nodeCtx.rootDir, "live-export-moved");
      const exportRes = await runCliSubprocess(
        clis.starHub.binPath,
        [
          "export",
          "--out",
          exportDir,
          "--node",
          nodeCtx.nodeId,
          ...hubAuthArgs,
        ],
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

      const verifiedExport = await moveAndVerifyOfflineExport({
        exportDir,
        movedExportDir,
        expectedSessionIds: completedPaths.map(([, info]) => info.sessionId),
      });

      for (const [pathKey, info] of completedPaths) {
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
          `${pathKey}: offline export missing turn IDs for ${info.sessionId}`,
        );
        assert.ok(
          sessionRecords.some(
            (record) =>
              record.kind === "user_prompt" && record.turnId === info.turn1Id,
          ),
          `${pathKey}: offline export missing Turn 1 user_prompt record`,
        );
        assert.ok(
          sessionRecords.some(
            (record) =>
              record.kind === "user_prompt" && record.turnId === info.turn2Id,
          ),
          `${pathKey}: offline export missing Turn 2 user_prompt record`,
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
          `${pathKey}: offline export missing Turn 1 kind='tool_call' records with toolCallId`,
        );
        assert.ok(
          turn2ToolRecords.length >= 1,
          `${pathKey}: offline export missing Turn 2 kind='tool_call' records with toolCallId`,
        );
        const toolCallIdsSet = new Set(
          sessionToolCalls.map((record) => record.toolCallId),
        );
        assert.ok(
          turn1ToolRecords.some((record) =>
            toolCallIdsSet.has(record.toolCallId!),
          ),
          `${pathKey}: offline export Turn 1 tool_call records missing tool_call context record`,
        );
        assert.ok(
          turn2ToolRecords.some((record) =>
            toolCallIdsSet.has(record.toolCallId!),
          ),
          `${pathKey}: offline export Turn 2 tool_call records missing tool_call context record`,
        );
        const distinctToolCallIds = new Set(
          [...turn1ToolRecords, ...turn2ToolRecords].map(
            (record) => record.toolCallId!,
          ),
        );
        assert.ok(
          distinctToolCallIds.size >= 2,
          `${pathKey}: offline export expected >= 2 distinct toolCallIds across both turns, got ${String(distinctToolCallIds.size)}`,
        );
        assert.ok(
          sessionRecords.some(
            (record) =>
              record.kind === "assistant_message" &&
              record.turnId === info.turn1Id,
          ),
          `${pathKey}: offline export missing Turn 1 assistant_message record`,
        );
        assert.ok(
          sessionRecords.some(
            (record) =>
              record.kind === "assistant_message" &&
              record.turnId === info.turn2Id,
          ),
          `${pathKey}: offline export missing Turn 2 assistant_message record`,
        );

        const combinedText = sessionRecords
          .map((record) => record.contentText ?? "")
          .join("\n");
        assert.ok(
          combinedText.includes(info.secretB),
          `${pathKey}: offline export missing Turn 1 prompt reference to secretB`,
        );
        const taskResultRecords = sessionRecords.filter(
          (record) =>
            record.kind === "tool_call" || record.kind === "assistant_message",
        );
        assert.ok(
          taskResultRecords.some((record) =>
            (record.contentText ?? "").includes(info.secretA),
          ),
          `${pathKey}: offline export missing task result evidence of secretA in tool_call or assistant_message records`,
        );

        const existing = reportByPath.get(pathKey)!;
        reportByPath.set(pathKey, {
          ...existing,
          offlineExportVerified: true,
          offlineExportTranscriptRecordsCount: sessionRecords.length,
          offlineExportToolCallRecordsCount:
            turn1ToolRecords.length + turn2ToolRecords.length,
          offlineExportTurn1ToolCallRecordsCount: turn1ToolRecords.length,
          offlineExportTurn2ToolCallRecordsCount: turn2ToolRecords.length,
          offlineExportDistinctToolCallIdsCount: distinctToolCallIds.size,
        });
      }

      hubArchiveVerified = completedPaths.length === 5;
      offlineExportVerified = completedPaths.length === 5;
      offlineExportDetails = {
        exportSummaryRecordsCount: exportSummary.recordsCount,
        exportSummaryGapsCount: exportSummary.gapsCount,
        exportSummaryInlineAttachmentsDownloaded:
          exportSummary.inlineAttachmentsDownloaded,
        verifiedTranscriptRecordsCount: verifiedExport.recordsCount,
        verifiedGapRecordsCount: verifiedExport.gapRecordsCount,
        verifiedAttachments: verifiedExport.verifiedAttachments,
      };
    }

    const failedPaths = [...reportByPath.values()].filter(
      (item) => item.status !== "PASS",
    );
    assert.equal(
      failedPaths.length,
      0,
      `Live five-path gate failed (${String(failedPaths.length)} paths not PASS): ${failedPaths.map((item) => `${item.pathKey}=${item.status}(${item.error ?? ""})`).join("; ")}`,
    );
    assert.equal(hubArchiveVerified, true);
    assert.equal(offlineExportVerified, true);
  } catch (error) {
    fatalErrorMessage = redactSecretsFromText(
      error instanceof Error ? error.message : String(error),
      secrets,
    );
    if (hub !== undefined) {
      const diagnostics = await hub
        .captureDiagnostics(fatalErrorMessage)
        .catch(() => "");
      if (diagnostics.length > 0) {
        process.stderr.write(
          `${redactSecretsFromText(diagnostics, secrets)}\n`,
        );
      }
    }
    throw error;
  } finally {
    const pathReports = LIVE_PATH_ORDER.map((key) => reportByPath.get(key)!);
    const preserved = nodeCtx?.isPreserved() === true;
    if (preserved && nodeCtx !== undefined && clis !== undefined) {
      const latestDiagnosticSnapshot =
        await captureManagedProcessDiagnosticSnapshot({
          starBinPath: clis.star.binPath,
          nodeCtx,
          secrets,
        });
      const unconfirmedWorktreePaths = [
        ...new Set([
          ...unconfirmedStops
            .map((item) => item.worktreePath)
            .filter((wt): wt is string => wt !== undefined),
          ...pathReports
            .filter(
              (item) =>
                item.scenePreservedOnTimeout === true &&
                item.worktreePath !== undefined,
            )
            .map((item) => item.worktreePath!),
        ]),
      ];
      preservedScene = {
        preservedRootDir: nodeCtx.rootDir,
        daemonPid: daemonPid ?? null,
        daemonPidAlive: daemonPid !== undefined ? isPidAlive(daemonPid) : false,
        unconfirmedWorktreePaths,
        unconfirmedStops,
        latestDiagnosticSnapshot,
      };
    }

    const overallStatus =
      fatalErrorMessage === undefined &&
      pathReports.every((item) => item.status === "PASS") &&
      hubArchiveVerified &&
      offlineExportVerified
        ? "PASS"
        : "FAIL";

    const reportPayload = {
      generatedAt: new Date().toISOString(),
      overallStatus,
      artifacts: {
        hubImageTag: hub?.imageTag ?? images?.first.tag ?? null,
        hubImageId: hub?.hubImageId ?? null,
        hubPlatformManifestDigest: hub?.platformManifestDigest ?? null,
        hubPlatform: images?.first.platform ?? null,
        hubObservedNodeArch: hub?.nodeArch ?? null,
        hubProductVersion: images?.first.version ?? null,
        starTarball:
          clis !== undefined
            ? {
                packageName: clis.star.artifact.packageName,
                filename: clis.star.artifact.filename,
                version: clis.star.artifact.version,
                sha256: clis.star.artifact.sha256,
              }
            : null,
        starHubTarball:
          clis !== undefined
            ? {
                packageName: clis.starHub.artifact.packageName,
                filename: clis.starHub.artifact.filename,
                version: clis.starHub.artifact.version,
                sha256: clis.starHub.artifact.sha256,
              }
            : null,
      },
      pinnedHarnessVersions: {
        codex: pinnedHarnessVersions.codex.version,
        agy: pinnedHarnessVersions.agy.version,
        mcode: pinnedHarnessVersions.mcode.version,
        opencode: pinnedHarnessVersions.opencode.version,
      },
      discoveredHarnessVersions: harnessVersions,
      preCleanupCheck:
        preCleanupCheck !== undefined
          ? {
              executed: true,
              ...preCleanupCheck,
            }
          : {
              executed: false,
              skippedReason: preserved
                ? "preserved_unconfirmed_stop"
                : "no_completed_paths_or_aborted_before_cleanup",
            },
      preservedScene: preservedScene ?? null,
      hubArchiveVerified,
      offlineExportVerified,
      offlineExportDetails: offlineExportDetails ?? null,
      paths: pathReports,
      ...(fatalErrorMessage !== undefined ? { error: fatalErrorMessage } : {}),
    };

    const serializedReport = redactSecretsFromText(
      `${JSON.stringify(reportPayload, null, 2)}\n`,
      secrets,
    );
    await mkdir(path.dirname(LIVE_REPORT_PATH), { recursive: true });
    await writeFile(LIVE_REPORT_PATH, serializedReport, "utf8");
    process.stdout.write(
      `=== LIVE HARNESS ACCEPTANCE REPORT ===\n${serializedReport}=== END LIVE REPORT ===\n`,
    );

    if (!preserved && daemonPid !== undefined && isPidAlive(daemonPid)) {
      try {
        process.kill(daemonPid, "SIGKILL");
      } catch {
        // Ignore already-exited daemon process.
      }
    }
    await nodeCtx?.cleanup().catch(() => undefined);
    await hub?.cleanup().catch(() => undefined);
    await images?.cleanup();
    await clis?.cleanup().catch(() => undefined);
  }
});
