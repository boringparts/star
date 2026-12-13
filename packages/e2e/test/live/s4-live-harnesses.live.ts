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
  transcriptRecordSchema,
  type CatalogModel,
  type ObservedTarget,
  type Turn,
} from "@star/protocol";
import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";

import {
  prepareInstalledS4Clis,
  type InstalledS4Clis,
} from "../support/s4-cli-packages.ts";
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
  runCliSubprocess,
  stopStarDaemonCleanly,
  waitForSessionsArchiveConfirmed,
  type CliExecResult,
  type IsolatedNodeContext,
} from "../support/s4-cli-runner.ts";
import { moveAndVerifyOfflineExport } from "../support/s4-export-verify.ts";
import {
  startIsolatedHubCompose,
  type StartedS4HubCompose,
} from "../support/s4-hub-compose.ts";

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
  readonly hubAttachmentsCount?: number | undefined;
  readonly offlineExportVerified?: boolean | undefined;
  readonly offlineExportTranscriptRecordsCount?: number | undefined;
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

  const native1 =
    obs1?.nativeSessionId ?? sessionObservedTarget?.nativeSessionId;
  const native2 =
    obs2?.nativeSessionId ?? sessionObservedTarget?.nativeSessionId;
  assert.ok(
    native1 !== undefined && native1.length > 0,
    `${target.pathKey}: Turn 1 missing observed nativeSessionId`,
  );
  assert.ok(
    native2 !== undefined && native2.length > 0,
    `${target.pathKey}: Turn 2 missing observed nativeSessionId`,
  );
  assert.equal(
    native2,
    native1,
    `${target.pathKey}: nativeSessionId drifted across turns (${native1} -> ${native2})`,
  );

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
}): Promise<Turn> {
  const waitRes: CliExecResult = await runCliSubprocess(
    options.starBinPath,
    ["wait", "--all", options.turnId, "--json"],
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
    ["interrupt", options.sessionId, "--turn", options.turnId, "--json"],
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
      ["status", options.sessionId, "--json"],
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
    throw new Error(
      `${options.label} timed out (interrupt=${interruptStatus}) and stop was NOT confirmed; preserving scene at ${options.nodeCtx.rootDir}`,
    );
  }

  throw new Error(
    `${options.label} did not finish within ${String(PER_TURN_WAIT_TIMEOUT_MS)}ms; interrupted cleanly (interrupt=${interruptStatus}): ${waitRes.stderr || waitRes.stdout}`,
  );
}

void test("S4 live four-harness five-path release acceptance: Docker Hub + standalone CLIs + persistence", async () => {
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

  let clis: InstalledS4Clis | undefined;
  let hub: StartedS4HubCompose | undefined;
  let nodeCtx: IsolatedNodeContext | undefined;
  let daemonPid: number | undefined;
  const harnessVersions: Record<string, string> = {};
  let hubArchiveVerified = false;
  let offlineExportVerified = false;
  let offlineExportDetails: Record<string, unknown> | undefined;
  let fatalErrorMessage: string | undefined;

  try {
    clis = await prepareInstalledS4Clis("star-s4-live-clis-");
    hub = await startIsolatedHubCompose({ mode: "live" });
    nodeCtx = await createIsolatedNodeContext({ mode: "live", hub });
    const secrets = [hub.ingestToken, hub.readToken];

    // 1. Preflight: verify all four pinned live harnesses on PATH and dynamically select five targets.
    const doctorRes = await runCliSubprocess(
      clis.star.binPath,
      ["doctor", "--json"],
      {
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        timeoutMs: 90_000,
        redactSecrets: secrets,
      },
    );
    assert.equal(doctorRes.exitCode, 0, doctorRes.stderr || doctorRes.stdout);
    const doctorData = parseDoctorOutput(doctorRes.stdout);
    assert.equal(doctorData.ok, true, "star doctor reported ok=false");
    daemonPid = doctorData.diagnostics.pid;

    for (const harnessName of ["codex", "agy", "mcode", "opencode"] as const) {
      const health = doctorData.diagnostics.harnesses.find(
        (item) => item.harness === harnessName,
      );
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
      ["models", "--refresh", "--json"],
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
        readonly turn1Id: string;
        readonly turn2Id: string;
      }
    >();

    // 2. Execute each of the five live paths sequentially: 1 session, 2 turns per Testing Decisions §4.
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

      try {
        const secretA = `S4A-${target.slug}-${randomBytes(6).toString("hex")}`;
        const secretB = `S4B-${target.slug}-${randomBytes(6).toString("hex")}`;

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
          "--json",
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
          `Use your file/shell tools to read input.txt in the current working directory (${currentWorktreePath}) ` +
          `and write its exact value on a single line into result.txt in the same working directory. ` +
          `Also memorize this verification code ONLY in conversation memory for my next message: ${secretB}. ` +
          `STRICT RULE FOR THIS TURN: do NOT write ${secretB} into result.txt or any file inside the working directory or git.`;

        const send1Res = await runCliSubprocess(
          clis.star.binPath,
          ["send", currentSessionId, "-p", turn1Prompt, "--detach", "--json"],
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
        });
        turn1Observed = turn1Result.observedTarget;

        const status1Res = await runCliSubprocess(
          clis.star.binPath,
          ["status", currentSessionId, "--json"],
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
        turn1ToolsCount = status1.toolCallsCount;

        const logs1Res = await runCliSubprocess(
          clis.star.binPath,
          ["logs", currentSessionId, "--tail", "60", "--json"],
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
          `result.txt must end up containing the original first line followed by the memorized verification code on line 2.`;

        const send2Res = await runCliSubprocess(
          clis.star.binPath,
          ["send", currentSessionId, "-p", turn2Prompt, "--detach", "--json"],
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
        });
        turn2Observed = turn2Result.observedTarget;

        const status2Res = await runCliSubprocess(
          clis.star.binPath,
          ["status", currentSessionId, "--json"],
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
        turn2ToolsCount = status2.toolCallsCount;

        const logs2Res = await runCliSubprocess(
          clis.star.binPath,
          ["logs", currentSessionId, "--tail", "100", "--json"],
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
          ["close", currentSessionId, "--keep-worktree", "--json"],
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
          scenePreservedOnTimeout: nodeCtx.isPreserved(),
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // 3. For all completed sessions, wait Hub confirm -> stop daemon -> restart Hub container -> query & export strictly via star-hub.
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

      await stopStarDaemonCleanly({
        starBinPath: clis.star.binPath,
        cwd: nodeCtx.repoDir,
        env: nodeCtx.starEnv,
        knownPid: daemonPid,
        redactSecrets: secrets,
      });
      assert.equal(isPidAlive(daemonPid), false);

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
          [...args, ...hubAuthArgs, "--json"],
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
          ["session", info.sessionId, "--limit", "1000"],
          `session ${pathKey}`,
          (raw) => hubSessionDetailResponseSchema.parse(raw),
        );
        assert.equal(
          sessDetail.turns.length,
          2,
          `${pathKey}: expected 2 turns on Hub`,
        );

        const t1Detail = await runStarHub(
          ["turn", info.turn1Id, "--limit", "1000"],
          `turn1 ${pathKey}`,
          (raw) => hubTurnDetailResponseSchema.parse(raw),
        );
        const t2Detail = await runStarHub(
          ["turn", info.turn2Id, "--limit", "1000"],
          `turn2 ${pathKey}`,
          (raw) => hubTurnDetailResponseSchema.parse(raw),
        );
        assert.equal(t1Detail.turn.turnId, info.turn1Id);
        assert.equal(t2Detail.turn.turnId, info.turn2Id);

        const firstPromptEntry = sessDetail.transcriptEntries.find(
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

        const attachmentsInSession = sessDetail.transcriptEntries.filter(
          (item) => item.attachment !== undefined,
        ).length;
        const existing = reportByPath.get(pathKey)!;
        reportByPath.set(pathKey, {
          ...existing,
          hubArchiveVerified: true,
          hubToolCallsCount: sessDetail.toolCalls.length,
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
          "--json",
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
          (record) => record.sessionId === info.sessionId,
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
        const combinedText = sessionRecords
          .map((record) => record.contentText ?? "")
          .join("\n");
        assert.ok(
          combinedText.includes(info.secretB),
          `${pathKey}: offline export missing Turn 1 prompt reference to secretB`,
        );

        const existing = reportByPath.get(pathKey)!;
        reportByPath.set(pathKey, {
          ...existing,
          offlineExportVerified: true,
          offlineExportTranscriptRecordsCount: sessionRecords.length,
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
    fatalErrorMessage = error instanceof Error ? error.message : String(error);
    if (hub !== undefined) {
      const diagnostics = await hub
        .captureDiagnostics(fatalErrorMessage)
        .catch(() => "");
      if (diagnostics.length > 0) {
        process.stderr.write(`${diagnostics}\n`);
      }
    }
    throw error;
  } finally {
    const pathReports = LIVE_PATH_ORDER.map((key) => reportByPath.get(key)!);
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
        hubImageTag: hub?.imageTag ?? null,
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
      hubArchiveVerified,
      offlineExportVerified,
      offlineExportDetails: offlineExportDetails ?? null,
      paths: pathReports,
      ...(fatalErrorMessage !== undefined ? { error: fatalErrorMessage } : {}),
    };

    const serializedReport = `${JSON.stringify(reportPayload, null, 2)}\n`;
    await mkdir(path.dirname(LIVE_REPORT_PATH), { recursive: true });
    await writeFile(LIVE_REPORT_PATH, serializedReport, "utf8");
    process.stdout.write(
      `=== S4 LIVE HARNESS ACCEPTANCE REPORT ===\n${serializedReport}=== END S4 LIVE REPORT ===\n`,
    );

    if (daemonPid !== undefined && isPidAlive(daemonPid)) {
      try {
        process.kill(daemonPid, "SIGKILL");
      } catch {
        // Ignore already-exited daemon process.
      }
    }
    await nodeCtx?.cleanup().catch(() => undefined);
    await hub?.cleanup().catch(() => undefined);
    await clis?.cleanup().catch(() => undefined);
  }
});
