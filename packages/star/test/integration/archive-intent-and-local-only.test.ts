import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { createDaemonApp } from "../../src/daemon/app.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { buildCallerArchiveIntent } from "../../src/shared/env.ts";
import {
  readNodeConfig,
  writeNodeConfigAtomic,
} from "../../src/shared/node-config.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  buildIsolatedPathWithoutHarnesses,
  sanitizeIsolatedBaseEnv,
} from "../support/codex-test-env.ts";
import {
  installFakeAcpBinaries,
  type FakeAcpConfig,
} from "../support/fake-acp-harness.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  writeFileSync(path.join(repoDir, "README.md"), "# temp repo\n", "utf8");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Star Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Star Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  for (const args of [
    ["init", "-b", "main"],
    ["add", "README.md"],
    ["commit", "-m", "initial commit"],
  ] as const) {
    const res = spawnSync("git", args, {
      cwd: repoDir,
      env,
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  }
}

function setupFakeMcodeEnv(options: {
  readonly rootDir: string;
  readonly stateDir: string;
  readonly acpConfig: FakeAcpConfig;
}): Readonly<Record<string, string>> {
  const binDir = path.join(options.rootDir, "bin");
  const cfgPath = path.join(options.rootDir, "fake-acp.json");
  const homeDir = path.join(options.rootDir, "home");
  mkdirSync(homeDir, { recursive: true });
  installFakeAcpBinaries({ binDir, configPath: cfgPath });
  writeFileSync(cfgPath, JSON.stringify(options.acpConfig, null, 2), "utf8");

  const sanitizedPath = buildIsolatedPathWithoutHarnesses(
    process.env.PATH,
    new Set(["codex", "opencode", "agy", "mcode"]),
    options.rootDir,
  );
  const isolatedPath = [binDir, ...(sanitizedPath ? [sanitizedPath] : [])].join(
    path.delimiter,
  );

  return sanitizeIsolatedBaseEnv(process.env, {
    PATH: isolatedPath,
    HOME: homeDir,
    MINIMAX_DATA_DIR: path.join(options.rootDir, "minimax-data"),
    STAR_STATE_DIR: options.stateDir,
    STAR_WORKTREES_DIR: path.join(options.rootDir, "worktrees"),
    STAR_FAKE_ACP_CONFIG: cfgPath,
    STAR_DISABLE_AGY_QUOTA: "1",
    STAR_HUB_SYNC_INTERVAL_MS: "60000",
  });
}

async function waitForTurnTerminal(
  app: ReturnType<typeof createDaemonApp>,
  sessionId: string,
  turnId: string,
  timeoutMs = 10_000,
): Promise<Readonly<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.request(
      `/v1/sessions/${encodeURIComponent(sessionId)}/status`,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Readonly<Record<string, unknown>>;
    const latestTurn = body.latestTurn as
      | Readonly<Record<string, unknown>>
      | undefined;
    const status = latestTurn?.status;
    if (
      latestTurn?.turnId === turnId &&
      typeof status === "string" &&
      status !== "running" &&
      status !== "stopping"
    ) {
      return body;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for turn ${turnId} to finish`);
}

void describe("Archive intent adjudication and local-only isolation", () => {
  void it("adjudicates kernel archive-intent conflicts at HTTP IPC before session creation, preserves requestId idempotency first, and never leaks tokens", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-intent-kern-"));
    let coord: DaemonCoordinator | undefined;
    try {
      const stateDirRaw = path.join(rootDir, "state");
      mkdirSync(stateDirRaw, { recursive: true });
      const stateDir = realpathSync(stateDirRaw);
      const repoDir = path.join(rootDir, "repo");
      initTempGitRepo(repoDir);

      const hubA = "http://127.0.0.1:4391";
      const hubB = "http://127.0.0.1:4392";
      const tokenA = "ingest_secret_alpha_12345";
      const tokenB = "ingest_secret_bravo_67890";
      const readToken = "read_only_secret_99999";

      const daemonEnv = setupFakeMcodeEnv({
        rootDir,
        stateDir,
        acpConfig: {
          harnessVersion: "0.9.0",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            { resultText: "ok", usage: { inputTokens: 1, outputTokens: 1 } },
          ],
        },
      });

      const bootCoordinator = (
        extraDaemonEnv: Readonly<Record<string, string | undefined>>,
      ): {
        readonly storage: StarStorage;
        readonly coordinator: DaemonCoordinator;
        readonly app: ReturnType<typeof createDaemonApp>;
      } => {
        const storage = new StarStorage({
          dbPath: path.join(stateDir, "star.db"),
          stateDir,
          nodeId: "node-intent-kernel",
        });
        const coordinator = new DaemonCoordinator({
          storage,
          daemonEnv: { ...daemonEnv, ...extraDaemonEnv },
          dbInitMs: 1,
        });
        return { storage, coordinator, app: createDaemonApp(coordinator) };
      };

      const postCreate = async (
        app: ReturnType<typeof createDaemonApp>,
        overrides: Readonly<Record<string, unknown>>,
      ) =>
        app.request("/v1/sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: repoDir,
            ...overrides,
          }),
        });

      // Phase 1: Unconfigured daemon (`effectiveSource = "none"`).
      let runtime = bootCoordinator({});
      coord = runtime.coordinator;

      // Clean caller -> accepted as local_only.
      const cleanCreateRes = await postCreate(runtime.app, {
        requestId: "req-clean-local",
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(cleanCreateRes.status, 201);
      const cleanBody = (await cleanCreateRes.json()) as {
        readonly session: {
          readonly sessionId: string;
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        };
      };
      assert.equal(cleanBody.session.archiveMode, "local_only");
      assert.equal(cleanBody.session.archiveHubUrl, undefined);

      // Direct IPC omitting callerArchiveIntent behaves identically to clean caller (`local_only` on `none`).
      const omittedNoneRes = await postCreate(runtime.app, {});
      assert.equal(omittedNoneRes.status, 201);
      const omittedNoneBody = (await omittedNoneRes.json()) as {
        readonly session: {
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        };
      };
      assert.equal(omittedNoneBody.session.archiveMode, "local_only");
      assert.equal(omittedNoneBody.session.archiveHubUrl, undefined);

      // Step 0: reusing exact requestId with altered `model` -> 409 IDEMPOTENCY_CONFLICT.
      const idempMismatch = await postCreate(runtime.app, {
        requestId: "req-clean-local",
        model: "acme/other-model",
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(idempMismatch.status, 409);
      const idempMismatchBody = (await idempMismatch.json()) as {
        readonly code: string;
      };
      assert.equal(idempMismatchBody.code, "IDEMPOTENCY_CONFLICT");

      // Direct IPC with query variables (STAR_HUB_READ_URL/STAR_HUB_READ_TOKEN) or legacy STAR_HUB_URL
      // on an unconfigured daemon still runs cleanly as `local_only`.
      for (const ignoredEnv of [
        { STAR_HUB_READ_TOKEN: readToken },
        { STAR_HUB_READ_URL: hubB, STAR_HUB_READ_TOKEN: readToken },
        { STAR_HUB_URL: hubB },
      ]) {
        const res = await postCreate(runtime.app, {
          callerArchiveIntent: buildCallerArchiveIntent(ignoredEnv),
        });
        assert.equal(res.status, 201);
        const body = (await res.json()) as {
          readonly session: {
            readonly archiveMode: string;
            readonly archiveHubUrl?: string;
          };
        };
        assert.equal(body.session.archiveMode, "local_only");
        assert.equal(body.session.archiveHubUrl, undefined);
      }

      const baselineSessions = runtime.storage.listSessionsPage({
        allRepos: true,
        includeClosed: true,
        limit: 1000,
      });
      assert.equal(baselineSessions.ok, true);
      const baselineSessionCount = baselineSessions.ok
        ? baselineSessions.items.length
        : 0;

      // Reject incomplete env pairs, invalid URL, invalid ingest token, and Direction B (`none` vs paired Hub).
      const conflictCases = [
        {
          label: "STAR_HUB_INGEST_URL without STAR_HUB_INGEST_TOKEN",
          intent: buildCallerArchiveIntent({ STAR_HUB_INGEST_URL: hubA }),
          expectedCode: "INCOMPLETE_HUB_ENV_PAIR",
        },
        {
          label: "STAR_HUB_INGEST_TOKEN without STAR_HUB_INGEST_URL",
          intent: buildCallerArchiveIntent({ STAR_HUB_INGEST_TOKEN: tokenA }),
          expectedCode: "INCOMPLETE_HUB_ENV_PAIR",
        },
        {
          label:
            "Legacy STAR_HUB_URL + STAR_HUB_INGEST_TOKEN (legacy URL ignored)",
          intent: buildCallerArchiveIntent({
            STAR_HUB_URL: hubA,
            STAR_HUB_INGEST_TOKEN: tokenA,
          }),
          expectedCode: "INCOMPLETE_HUB_ENV_PAIR",
        },
        {
          label: "Invalid STAR_HUB_INGEST_URL with credentials",
          intent: buildCallerArchiveIntent({
            STAR_HUB_INGEST_URL: `https://user:${tokenA}@bad.invalid:9000`,
          }),
          expectedCode: "INVALID_HUB_URL",
        },
        {
          label: "Direct IPC invalid hubUrl without precomputed error",
          intent: {
            hubUrlPresent: true,
            hubUrl: "ftp://bad.invalid:9000",
            ingestTokenPresent: true,
            ingestTokenFingerprint: "0123456789abcdef",
          },
          expectedCode: "INVALID_HUB_URL",
        },
        {
          label:
            "STAR_HUB_INGEST_URL + STAR_HUB_READ_TOKEN missing ingest token",
          intent: buildCallerArchiveIntent({
            STAR_HUB_INGEST_URL: hubA,
            STAR_HUB_READ_TOKEN: readToken,
          }),
          expectedCode: "INCOMPLETE_HUB_ENV_PAIR",
        },
        {
          label: "Invalid STAR_HUB_INGEST_TOKEN with newline",
          intent: buildCallerArchiveIntent({
            STAR_HUB_INGEST_URL: hubA,
            STAR_HUB_INGEST_TOKEN: `${tokenA}_nl\ninjected`,
          }),
          expectedCode: "INVALID_HUB_INGEST_TOKEN",
        },
        {
          label: "Invalid STAR_HUB_INGEST_TOKEN with control char",
          intent: buildCallerArchiveIntent({
            STAR_HUB_INGEST_URL: hubA,
            STAR_HUB_INGEST_TOKEN: `${tokenA}_ctrl\u0007`,
          }),
          expectedCode: "INVALID_HUB_INGEST_TOKEN",
        },
        {
          label: "Invalid STAR_HUB_INGEST_TOKEN with non-ByteString char",
          intent: buildCallerArchiveIntent({
            STAR_HUB_INGEST_URL: hubA,
            STAR_HUB_INGEST_TOKEN: `${tokenA}_中文`,
          }),
          expectedCode: "INVALID_HUB_INGEST_TOKEN",
        },
      ] as const;

      for (const tc of conflictCases) {
        const res = await postCreate(runtime.app, {
          callerArchiveIntent: tc.intent,
        });
        assert.equal(res.status, 409, `${tc.label} should return HTTP 409`);
        const body = (await res.json()) as {
          readonly code: string;
          readonly message: string;
        };
        assert.equal(body.code, tc.expectedCode, tc.label);
        assert.equal(body.message.includes(tokenA), false, tc.label);
        assert.equal(body.message.includes(tokenB), false, tc.label);
        assert.equal(body.message.includes(readToken), false, tc.label);
        assert.equal(body.message.includes("STAR_HUB_URL"), false, tc.label);
        if (
          tc.expectedCode === "INCOMPLETE_HUB_ENV_PAIR" ||
          tc.expectedCode === "INVALID_HUB_INGEST_TOKEN"
        ) {
          assert.match(body.message, /--token-stdin/u, tc.label);
          assert.doesNotMatch(body.message, /--local-only/u, tc.label);
        }
        const currentSessions = runtime.storage.listSessionsPage({
          allRepos: true,
          includeClosed: true,
          limit: 1000,
        });
        assert.equal(currentSessions.ok, true);
        assert.equal(
          currentSessions.ok ? currentSessions.items.length : -1,
          baselineSessionCount,
          `${tc.label} must reject before creating session`,
        );
      }

      // Direction B: local_only daemon vs valid paired caller Hub env -> proceeds as local_only with archiveNotice!
      const dirBDegraded = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubA,
          STAR_HUB_INGEST_TOKEN: tokenA,
        }),
      });
      assert.equal(dirBDegraded.status, 201);
      const dirBDegradedBody = (await dirBDegraded.json()) as {
        readonly session: {
          readonly archiveMode: string;
          readonly archiveHubUrl?: string;
        };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
          readonly callerHubUrl?: string;
          readonly nodeHubUrl?: string;
        };
      };
      assert.equal(dirBDegradedBody.session.archiveMode, "local_only");
      assert.equal(dirBDegradedBody.session.archiveHubUrl, undefined);
      assert.equal(
        dirBDegradedBody.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(dirBDegradedBody.archiveNotice?.queued, false);
      assert.equal(dirBDegradedBody.archiveNotice?.callerHubUrl, hubA);
      assert.equal(dirBDegradedBody.archiveNotice?.nodeHubUrl, undefined);

      // Unapplied disk edit to config.json -> 409 UNAPPLIED_NODE_CONFIG, while Step 0 requestId replay still succeeds!
      writeNodeConfigAtomic(stateDir, {
        schemaVersion: 2,
        nodeId: "node-intent-kernel",
        hub: {
          url: hubA,
          ingestToken: tokenA,
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      const unappliedRes = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(unappliedRes.status, 409);
      const unappliedBody = (await unappliedRes.json()) as {
        readonly code: string;
      };
      assert.equal(unappliedBody.code, "UNAPPLIED_NODE_CONFIG");

      // Step 0 replay survives unapplied config change AND caller env conflict!
      const replayRes = await postCreate(runtime.app, {
        requestId: "req-clean-local",
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: tokenB,
        }),
      });
      assert.equal(replayRes.status, 200);
      const replayBody = (await replayRes.json()) as {
        readonly reused: boolean;
        readonly session: { readonly sessionId: string };
      };
      assert.equal(replayBody.reused, true);
      assert.equal(replayBody.session.sessionId, cleanBody.session.sessionId);

      // Removed `localOnly` field in direct IPC payload is strictly rejected.
      const rejectedLocalOnlyRes = await postCreate(runtime.app, {
        localOnly: true,
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(rejectedLocalOnlyRes.status >= 400, true);

      await runtime.coordinator.shutdown();
      coord = undefined;

      // Phase 2: Restart with persisted config targeting hubA/tokenA (`effectiveSource = "persisted"`).
      runtime = bootCoordinator({});
      coord = runtime.coordinator;

      // Clean caller -> uses persisted hubA; read-only token alone -> also allowed (`persisted` active);
      // matching paired caller -> allowed; URL without ingest token -> rejected (no cross-source splice!);
      // different token fingerprint or different hub -> rejected!
      const persistedClean = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(persistedClean.status, 201);
      assert.equal(
        (
          (await persistedClean.json()) as {
            session: { archiveHubUrl?: string };
          }
        ).session.archiveHubUrl,
        hubA,
      );

      // Direct IPC omitting callerArchiveIntent reuses persisted default hub.
      const persistedOmitted = await postCreate(runtime.app, {});
      assert.equal(persistedOmitted.status, 201);
      assert.equal(
        (
          (await persistedOmitted.json()) as {
            session: { archiveHubUrl?: string };
          }
        ).session.archiveHubUrl,
        hubA,
      );

      const persistedWithReadOnly = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_READ_URL: hubB,
          STAR_HUB_READ_TOKEN: readToken,
        }),
      });
      assert.equal(persistedWithReadOnly.status, 201);
      assert.equal(
        (
          (await persistedWithReadOnly.json()) as {
            session: { archiveHubUrl?: string };
          }
        ).session.archiveHubUrl,
        hubA,
      );

      const persistedMatchedEnv = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: `${hubA}/`,
          STAR_HUB_INGEST_TOKEN: tokenA,
        }),
      });
      assert.equal(persistedMatchedEnv.status, 201);

      const persistedNoTokenSplice = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubA,
        }),
      });
      assert.equal(persistedNoTokenSplice.status, 409);
      assert.equal(
        ((await persistedNoTokenSplice.json()) as { code: string }).code,
        "INCOMPLETE_HUB_ENV_PAIR",
      );

      const persistedUrlPlusRead = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubA,
          STAR_HUB_READ_TOKEN: readToken,
        }),
      });
      assert.equal(persistedUrlPlusRead.status, 409);
      assert.equal(
        ((await persistedUrlPlusRead.json()) as { code: string }).code,
        "INCOMPLETE_HUB_ENV_PAIR",
      );

      const persistedTokenMismatch = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubA,
          STAR_HUB_INGEST_TOKEN: tokenB,
        }),
      });
      assert.equal(persistedTokenMismatch.status, 201);
      const tokenMismatchBody = (await persistedTokenMismatch.json()) as {
        readonly session: { readonly archiveMode: string };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
          readonly callerHubUrl?: string;
          readonly nodeHubUrl?: string;
        };
      };
      assert.equal(tokenMismatchBody.session.archiveMode, "local_only");
      assert.equal(
        tokenMismatchBody.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(tokenMismatchBody.archiveNotice?.queued, false);
      assert.equal(tokenMismatchBody.archiveNotice?.callerHubUrl, hubA);
      assert.equal(tokenMismatchBody.archiveNotice?.nodeHubUrl, hubA);

      const persistedHubMismatch = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubB,
          STAR_HUB_INGEST_TOKEN: tokenB,
        }),
      });
      assert.equal(persistedHubMismatch.status, 201);
      const hubMismatchBody = (await persistedHubMismatch.json()) as {
        readonly session: { readonly archiveMode: string };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
          readonly callerHubUrl?: string;
          readonly nodeHubUrl?: string;
        };
      };
      assert.equal(hubMismatchBody.session.archiveMode, "local_only");
      assert.equal(
        hubMismatchBody.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(hubMismatchBody.archiveNotice?.queued, false);
      assert.equal(hubMismatchBody.archiveNotice?.callerHubUrl, hubB);
      assert.equal(hubMismatchBody.archiveNotice?.nodeHubUrl, hubA);

      // Runtime config.json nodeId conflict -> 409 NODE_CONFIG_CORRUPT (never masked as UNAPPLIED_NODE_CONFIG or INCOMPLETE_HUB_ENV_PAIR).
      writeNodeConfigAtomic(stateDir, {
        schemaVersion: 2,
        nodeId: "node-tampered-runtime",
        hub: {
          url: hubA,
          ingestToken: tokenA,
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      const runtimeNodeConflictClean = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(runtimeNodeConflictClean.status, 409);
      assert.equal(
        ((await runtimeNodeConflictClean.json()) as { code: string }).code,
        "NODE_CONFIG_CORRUPT",
      );
      const runtimeNodeConflictHalfEnv = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubB,
        }),
      });
      assert.equal(runtimeNodeConflictHalfEnv.status, 409);
      assert.equal(
        ((await runtimeNodeConflictHalfEnv.json()) as { code: string }).code,
        "NODE_CONFIG_CORRUPT",
      );

      // Corrupt config.json -> 409 NODE_CONFIG_CORRUPT (and removed `localOnly` is rejected).
      writeFileSync(path.join(stateDir, "config.json"), "{broken json", "utf8");
      const corruptInvoke = await runtime.app.request("/v1/sessions/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "hello",
          callerArchiveIntent: buildCallerArchiveIntent({}),
        }),
      });
      assert.equal(corruptInvoke.status, 409);
      assert.equal(
        ((await corruptInvoke.json()) as { code: string }).code,
        "NODE_CONFIG_CORRUPT",
      );

      const corruptLocalOnlyInvoke = await runtime.app.request(
        "/v1/sessions/invoke",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: repoDir,
            prompt: "hello",
            localOnly: true,
            callerArchiveIntent: buildCallerArchiveIntent({}),
          }),
        },
      );
      assert.equal(corruptLocalOnlyInvoke.status >= 400, true);

      // Cold-start with valid JSON/schema config.json specifying a conflicting nodeId -> 409 NODE_CONFIG_CORRUPT
      // (never masked by UNAPPLIED_NODE_CONFIG or single-env INCOMPLETE_HUB_ENV_PAIR).
      await runtime.coordinator.shutdown();
      coord = undefined;
      writeNodeConfigAtomic(stateDir, {
        schemaVersion: 2,
        nodeId: "node-tampered-cold-boot",
        hub: {
          url: hubA,
          ingestToken: tokenA,
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });
      runtime = bootCoordinator({});
      coord = runtime.coordinator;
      assert.equal(runtime.coordinator.configState, "corrupt");

      const coldNodeConflictClean = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(coldNodeConflictClean.status, 409);
      assert.equal(
        ((await coldNodeConflictClean.json()) as { code: string }).code,
        "NODE_CONFIG_CORRUPT",
      );
      const coldNodeConflictHalfEnv = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubA,
        }),
      });
      assert.equal(coldNodeConflictHalfEnv.status, 409);
      assert.equal(
        ((await coldNodeConflictHalfEnv.json()) as { code: string }).code,
        "NODE_CONFIG_CORRUPT",
      );
      const coldNodeConflictLocalOnly = await postCreate(runtime.app, {
        localOnly: true,
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(coldNodeConflictLocalOnly.status >= 400, true);

      await runtime.coordinator.shutdown();
      coord = undefined;

      // Phase 3: Remove config.json and start with `ephemeral_env` (`Direction A`).
      rmSync(path.join(stateDir, "config.json"));
      runtime = bootCoordinator({
        STAR_HUB_INGEST_URL: hubA,
        STAR_HUB_INGEST_TOKEN: tokenA,
      });
      coord = runtime.coordinator;

      // Direction A: clean caller degrades to local_only with archiveNotice (`queued: false`).
      const dirAClean = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(dirAClean.status, 201);
      const dirACleanBody = (await dirAClean.json()) as {
        readonly session: { readonly archiveMode: string };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
          readonly nodeHubUrl?: string;
        };
      };
      assert.equal(dirACleanBody.session.archiveMode, "local_only");
      assert.equal(
        dirACleanBody.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(dirACleanBody.archiveNotice?.queued, false);
      assert.equal(dirACleanBody.archiveNotice?.nodeHubUrl, hubA);

      // Direction A via direct IPC omitting callerArchiveIntent also degrades cleanly on both create and invoke.
      const dirAOmittedCreate = await postCreate(runtime.app, {});
      assert.equal(dirAOmittedCreate.status, 201);
      const dirAOmittedCreateBody = (await dirAOmittedCreate.json()) as {
        readonly session: { readonly archiveMode: string };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
        };
      };
      assert.equal(dirAOmittedCreateBody.session.archiveMode, "local_only");
      assert.equal(
        dirAOmittedCreateBody.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(dirAOmittedCreateBody.archiveNotice?.queued, false);

      const dirAOmittedInvoke = await runtime.app.request(
        "/v1/sessions/invoke",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: repoDir,
            prompt: "degraded-omitted-intent",
          }),
        },
      );
      assert.equal(dirAOmittedInvoke.status, 201);
      const dirAOmittedInvokeBody = (await dirAOmittedInvoke.json()) as {
        readonly session: {
          readonly sessionId: string;
          readonly archiveMode: string;
        };
        readonly turn: { readonly turnId: string };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
        };
      };
      assert.equal(dirAOmittedInvokeBody.session.archiveMode, "local_only");
      assert.equal(
        dirAOmittedInvokeBody.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(dirAOmittedInvokeBody.archiveNotice?.queued, false);
      await waitForTurnTerminal(
        runtime.app,
        dirAOmittedInvokeBody.session.sessionId,
        dirAOmittedInvokeBody.turn.turnId,
      );

      // Ephemeral same URL + mismatched token -> degrades to local_only with archiveNotice.
      const dirATokenMismatch = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubA,
          STAR_HUB_INGEST_TOKEN: tokenB,
        }),
      });
      assert.equal(dirATokenMismatch.status, 201);
      const dirATokenMismatchBody = (await dirATokenMismatch.json()) as {
        readonly session: { readonly archiveMode: string };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
        };
      };
      assert.equal(dirATokenMismatchBody.session.archiveMode, "local_only");
      assert.equal(
        dirATokenMismatchBody.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(dirATokenMismatchBody.archiveNotice?.queued, false);

      // Ephemeral matching URL + token -> allowed (201) without creating config.json.
      const dirAMatch = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({
          STAR_HUB_INGEST_URL: hubA,
          STAR_HUB_INGEST_TOKEN: tokenA,
        }),
      });
      assert.equal(dirAMatch.status, 201);
      assert.equal(
        ((await dirAMatch.json()) as { session: { archiveHubUrl?: string } })
          .session.archiveHubUrl,
        hubA,
      );
      // Phase 4: Daemon started with invalid STAR_HUB_INGEST_TOKEN (`\n` / control / non-ByteString):
      // never stores token in `#ephemeralHubTokens`, reports sanitized archiveConfigError, rejects default create/invoke,
      // and allows `localOnly: true` bypass.
      await runtime.coordinator.shutdown();
      coord = undefined;
      const badDaemonToken = `${tokenA}_daemon_bad\nline2`;
      runtime = bootCoordinator({
        STAR_HUB_INGEST_URL: hubA,
        STAR_HUB_INGEST_TOKEN: badDaemonToken,
      });
      coord = runtime.coordinator;
      assert.deepStrictEqual(runtime.coordinator.resolveHubAuth(hubA), {
        token: null,
        source: "none",
      });
      const badDaemonStatus = runtime.coordinator.getDaemonStatus();
      assert.equal(badDaemonStatus.config.effectiveSource, "none");
      assert.ok(badDaemonStatus.config.archiveConfigError !== undefined);
      assert.equal(
        badDaemonStatus.config.archiveConfigError.includes(tokenA),
        false,
      );
      const badDaemonReject = await postCreate(runtime.app, {
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(badDaemonReject.status, 409);
      const badDaemonRejectBody = (await badDaemonReject.json()) as {
        readonly code: string;
        readonly message: string;
      };
      assert.equal(badDaemonRejectBody.code, "INVALID_HUB_INGEST_TOKEN");
      assert.equal(badDaemonRejectBody.message.includes(tokenA), false);

      const badDaemonLocalOnly = await postCreate(runtime.app, {
        localOnly: true,
        callerArchiveIntent: buildCallerArchiveIntent({}),
      });
      assert.equal(badDaemonLocalOnly.status >= 400, true);
    } finally {
      if (coord !== undefined) {
        await coord.shutdown();
      }
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  void it("marks 429 rate-limit quota snapshots from local-only turns as local_only_turn and excludes them from outbox and node sync telemetry", async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), "star-quota-kern-"));
    let coord: DaemonCoordinator | undefined;
    try {
      const stateDirRaw = path.join(rootDir, "state");
      mkdirSync(stateDirRaw, { recursive: true });
      const stateDir = realpathSync(stateDirRaw);
      const repoDir = path.join(rootDir, "repo");
      initTempGitRepo(repoDir);

      const hubA = "http://127.0.0.1:4393";
      const tokenA = "ingest_secret_quota_a";
      const canary429 = "CANARY_429_LOCAL_ONLY_LEAK_TOKEN_9876";

      writeNodeConfigAtomic(stateDir, {
        schemaVersion: 2,
        nodeId: "node-quota-kern",
        hub: {
          url: hubA,
          ingestToken: tokenA,
          updatedAt: new Date().toISOString(),
        },
        paused: false,
        updatedAt: new Date().toISOString(),
      });

      const daemonEnv = setupFakeMcodeEnv({
        rootDir,
        stateDir,
        acpConfig: {
          harnessVersion: "0.9.0",
          authenticated: true,
          quotaWindows: [
            {
              scope: "pool",
              pool: "3p",
              windowKey: "daily",
              remainingPercent: 75,
            },
          ],
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPromptIncludes: "trigger-local-429",
              failTurn: {
                rpcCode: 429,
                message: `429 Too Many Requests: ${canary429}`,
              },
            },
            {
              matchPromptIncludes: "hub-ok",
              resultText: "archived fine",
              usage: { inputTokens: 2, outputTokens: 3 },
            },
          ],
        },
      });

      const storage = new StarStorage({
        dbPath: path.join(stateDir, "star.db"),
        stateDir,
        nodeId: "node-quota-kern",
      });
      coord = new DaemonCoordinator({
        storage,
        daemonEnv,
        dbInitMs: 1,
      });
      const app = createDaemonApp(coord);

      // Run node probe first (`node_probe`).
      const probeRes = await app.request("/v1/quota?refresh=true");
      assert.equal(probeRes.status, 200);

      // Run conflict-degraded local-only invoke hitting 429 rate limit containing canary string.
      const localRes = await app.request("/v1/sessions/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "trigger-local-429",
          callerArchiveIntent: buildCallerArchiveIntent({
            STAR_HUB_INGEST_URL: "http://127.0.0.1:4399",
            STAR_HUB_INGEST_TOKEN: "conflicting_tok_4399",
          }),
        }),
      });
      assert.equal(localRes.status, 201);
      const localData = (await localRes.json()) as {
        readonly session: {
          readonly sessionId: string;
          readonly archiveMode: string;
        };
        readonly turn: { readonly turnId: string };
        readonly archiveNotice?: {
          readonly code: string;
          readonly queued: boolean;
        };
      };
      assert.equal(localData.session.archiveMode, "local_only");
      assert.equal(
        localData.archiveNotice?.code,
        "ARCHIVE_DESTINATION_CONFLICT",
      );
      assert.equal(localData.archiveNotice?.queued, false);
      const localTerm = await waitForTurnTerminal(
        app,
        localData.session.sessionId,
        localData.turn.turnId,
      );
      assert.equal(
        (localTerm.latestTurn as { status: string }).status,
        "failed",
      );

      // Run archiveable hub session -> usage ledger must NOT reference the `local_only_turn` snapshot!
      const hubRes = await app.request("/v1/sessions/invoke", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: repoDir,
          prompt: "hub-ok",
          callerArchiveIntent: buildCallerArchiveIntent({}),
        }),
      });
      assert.equal(hubRes.status, 201);
      const hubData = (await hubRes.json()) as {
        readonly session: { readonly sessionId: string };
        readonly turn: { readonly turnId: string };
      };
      const hubTerm = await waitForTurnTerminal(
        app,
        hubData.session.sessionId,
        hubData.turn.turnId,
      );
      assert.equal(
        (hubTerm.latestTurn as { status: string }).status,
        "completed",
      );

      // Local `GET /v1/quota` sees the 429 error locally.
      const localQuota = await app.request("/v1/quota");
      assert.equal(localQuota.status, 200);
      assert.ok(JSON.stringify(await localQuota.json()).includes(canary429));

      // Outbox + `node_probe` snapshots must NEVER contain canary429.
      const batch = storage.readPendingOutboxBatch({
        targetHubUrl: hubA,
        extraQuotaSnapshots: storage.getLatestQuotaSnapshots({
          originScopes: ["node_probe"],
        }),
      });
      assert.ok(batch !== undefined);
      assert.equal(JSON.stringify(batch).includes(canary429), false);

      // Also verify via SQLite that `local_only_turn` row exists and outbox has zero mentions of it.
      const inspectDb = new DatabaseSync(path.join(stateDir, "star.db"), {
        readOnly: true,
      });
      const qRows = inspectDb
        .prepare(
          "SELECT origin_scope, rate_limit_error FROM quota_snapshots ORDER BY observed_at ASC",
        )
        .all() as { origin_scope: string; rate_limit_error: string | null }[];
      const outboxText = JSON.stringify(
        inspectDb.prepare("SELECT payload_json FROM outbox").all(),
      );
      inspectDb.close();

      assert.ok(
        qRows.some(
          (r) =>
            r.origin_scope === "local_only_turn" &&
            (r.rate_limit_error ?? "").includes(canary429),
        ),
      );
      assert.equal(outboxText.includes(canary429), false);
    } finally {
      if (coord !== undefined) {
        await coord.shutdown();
      }
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  void it("enforces archive-intent conflicts and --local-only parity across CLI, SDK, and IPC without blocking existing sessions or failing on offline/401 Hubs", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        fakeConfig: {
          harnessVersion: "0.9.1",
          authenticated: true,
          quotaWindows: [
            {
              scope: "pool",
              pool: "3p",
              windowKey: "daily",
              remainingPercent: 90,
            },
          ],
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPromptIncludes: "follow-up-local",
              resultText: "continued-local-reply",
              usage: { inputTokens: 2, outputTokens: 2 },
            },
            {
              resultText: "default-ok",
              usage: { inputTokens: 1, outputTokens: 2 },
            },
          ],
        },
      },
      async (ctx) => {
        const hubA = "http://127.0.0.1:4395";
        const hubB = "http://127.0.0.1:4396";
        const tokenA = "tok_alpha_secret";
        const tokenB = "tok_bravo_secret";
        const readTok = "tok_read_secret";

        // Reserve guaranteed closed loopback port & mock 401 server for offline/auth tests.
        const closedServer = createServer();
        await new Promise<void>((resolve) =>
          closedServer.listen(0, "127.0.0.1", resolve),
        );
        const closedAddr = closedServer.address();
        assert.ok(closedAddr !== null && typeof closedAddr !== "string");
        const offlineHubUrl = `http://127.0.0.1:${String(closedAddr.port)}`;
        await new Promise<void>((resolve) =>
          closedServer.close(() => resolve()),
        );

        const rejecting401Server = createServer((_req, res) => {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: "UNAUTHORIZED",
              message: "bad ingest token",
            }),
          );
        });
        await new Promise<void>((resolve) =>
          rejecting401Server.listen(0, "127.0.0.1", resolve),
        );

        try {
          const auth401Addr = rejecting401Server.address();
          assert.ok(auth401Addr !== null && typeof auth401Addr !== "string");
          const rejecting401Url = `http://127.0.0.1:${String(auth401Addr.port)}`;

          const sdkClean = createStarClient({ cwd: ctx.repoDir, env: ctx.env });

          // 1. Create an existing open session while daemon is clean local-only.
          const existingCreated = await sdkClean.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            requestId: "req-existing",
          });
          const existingTurn = await sdkClean.sendTurnAndWait({
            sessionId: existingCreated.session.sessionId,
            prompt: "initial-existing-turn",
            requestId: "req-existing-turn",
          });
          assert.equal(existingTurn.turn.status, "completed");

          // Verify Step 0 idempotency precedence on SDK & CLI when `model` differs,
          // and runtime rejection of removed `localOnly` override.
          await assert.rejects(
            () =>
              sdkClean.createSession({
                harness: "mcode",
                model: "acme/other-model",
                workspace: "inherit",
                requestId: "req-existing",
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.code === "IDEMPOTENCY_CONFLICT" &&
              err.status === 409,
          );
          const cliToggleRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/other-model",
              "--workspace",
              "inherit",
              "--request-id",
              "req-existing",
            ],
          });
          assert.notEqual(cliToggleRes.exitCode, 0);
          assert.match(
            cliToggleRes.stdout + cliToggleRes.stderr,
            /IDEMPOTENCY_CONFLICT/u,
          );
          await assert.rejects(
            () =>
              sdkClean.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                localOnly: true,
              } as unknown as Parameters<typeof sdkClean.createSession>[0]),
            (err: unknown) =>
              isStarClientError(err) &&
              err.code === "ARCHIVE_OVERRIDE_FORBIDDEN",
          );

          // 2. Reject destination overrides on `sendTurn`, `createSession`, and `invoke`.
          await assert.rejects(
            () =>
              sdkClean.sendTurn({
                sessionId: existingCreated.session.sessionId,
                prompt: "nope",
                localOnly: true,
              } as unknown as Parameters<typeof sdkClean.sendTurn>[0]),
            (err: unknown) =>
              isStarClientError(err) && err.category === "invalid_argument",
          );
          await assert.rejects(
            () =>
              sdkClean.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                archiveHubUrl: hubA,
              } as unknown as Parameters<typeof sdkClean.createSession>[0]),
            (err: unknown) =>
              isStarClientError(err) && err.category === "invalid_argument",
          );

          // 2b. Unconfigured node ignores query variables (`STAR_HUB_READ_*`) and legacy `STAR_HUB_URL`:
          // default create, invoke, and passive `doctor --no-refresh` succeed locally with zero config errors.
          for (const readOrLegacyEnv of [
            { ...ctx.env, STAR_HUB_READ_TOKEN: readTok },
            {
              ...ctx.env,
              STAR_HUB_READ_URL: hubB,
              STAR_HUB_READ_TOKEN: readTok,
            },
            { ...ctx.env, STAR_HUB_URL: hubB },
          ]) {
            const readSdk = createStarClient({
              cwd: ctx.repoDir,
              env: readOrLegacyEnv,
            });
            const localReadCreated = await readSdk.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
            });
            assert.equal(localReadCreated.session.archiveMode, "local_only");
            assert.equal(localReadCreated.session.archiveHubUrl, undefined);

            const readDoctorCli = await runSourceCliCommand({
              cwd: ctx.repoDir,
              env: readOrLegacyEnv,
              args: ["doctor", "--no-refresh"],
            });
            assert.equal(readDoctorCli.exitCode, 0, readDoctorCli.stderr);
            const docPayload = JSON.parse(readDoctorCli.stdout) as {
              readonly data: {
                readonly configReport?: {
                  readonly callerEnv: {
                    readonly archiveMode: string;
                    readonly configError?: string;
                  };
                };
              };
            };
            assert.equal(
              docPayload.data.configReport?.callerEnv.archiveMode,
              "local_only",
            );
            assert.equal(
              docPayload.data.configReport?.callerEnv.configError,
              undefined,
            );
            assert.equal(
              "hasReadToken" in (docPayload.data.configReport?.callerEnv ?? {}),
              false,
            );
            await readSdk.closeSession({
              sessionId: localReadCreated.session.sessionId,
            });
          }

          const worktreeRoot = path.join(ctx.rootDir, "worktrees");
          const countWorktreeDirs = () =>
            existsSync(worktreeRoot)
              ? readdirSync(worktreeRoot, { recursive: true }).length
              : 0;
          const worktreeBeforeConflicts = countWorktreeDirs();
          const sessionsBeforeConflicts = (
            await sdkClean.listSessions({ allRepos: true })
          ).items.length;

          // 3. Conflict matrix across SDK + CLI + existing operations remaining unblocked,
          // while verifying `localOnly: true` / `--local-only` succeeds for every invalid env case.
          const invalidLineToken1 = `${tokenA}_bad_nl_1`;
          const invalidLineToken2 = `${tokenA}_bad_nl_2`;
          const conflictEnvCases = [
            {
              name: "INGEST_URL only",
              env: { ...ctx.env, STAR_HUB_INGEST_URL: hubA },
              code: "INCOMPLETE_HUB_ENV_PAIR",
            },
            {
              name: "INGEST_TOKEN only",
              env: { ...ctx.env, STAR_HUB_INGEST_TOKEN: tokenA },
              code: "INCOMPLETE_HUB_ENV_PAIR",
            },
            {
              name: "Legacy STAR_HUB_URL + INGEST_TOKEN",
              env: {
                ...ctx.env,
                STAR_HUB_URL: hubA,
                STAR_HUB_INGEST_TOKEN: tokenA,
              },
              code: "INCOMPLETE_HUB_ENV_PAIR",
            },
            {
              name: "INGEST_URL + READ_TOKEN (missing INGEST_TOKEN)",
              env: {
                ...ctx.env,
                STAR_HUB_INGEST_URL: hubA,
                STAR_HUB_READ_TOKEN: readTok,
              },
              code: "INCOMPLETE_HUB_ENV_PAIR",
            },
            {
              name: "Invalid URL",
              env: {
                ...ctx.env,
                STAR_HUB_INGEST_URL: `https://admin:${tokenA}@bad.invalid:9090`,
              },
              code: "INVALID_HUB_URL",
            },
            {
              name: "Invalid newline INGEST_TOKEN",
              env: {
                ...ctx.env,
                STAR_HUB_INGEST_URL: hubA,
                STAR_HUB_INGEST_TOKEN: `${invalidLineToken1}\n${invalidLineToken2}`,
              },
              code: "INVALID_HUB_INGEST_TOKEN",
            },
            {
              name: "Invalid control-char INGEST_TOKEN",
              env: {
                ...ctx.env,
                STAR_HUB_INGEST_URL: hubA,
                STAR_HUB_INGEST_TOKEN: `${tokenA}\u0007bell`,
              },
              code: "INVALID_HUB_INGEST_TOKEN",
            },
            {
              name: "Invalid non-ByteString INGEST_TOKEN",
              env: {
                ...ctx.env,
                STAR_HUB_INGEST_URL: hubA,
                STAR_HUB_INGEST_TOKEN: `${tokenA}_中文`,
              },
              code: "INVALID_HUB_INGEST_TOKEN",
            },
          ] as const;

          let expectedSessionsCount = sessionsBeforeConflicts;
          for (const tc of conflictEnvCases) {
            const badSdk = createStarClient({ cwd: ctx.repoDir, env: tc.env });
            await assert.rejects(
              () =>
                badSdk.createSession({
                  harness: "mcode",
                  model: "acme/shared-model",
                  workspace: "worktree",
                }),
              (err: unknown) =>
                isStarClientError(err) &&
                err.category === "config_conflict" &&
                err.code === tc.code &&
                !err.message.includes(tokenA) &&
                !err.message.includes(invalidLineToken1) &&
                !err.message.includes(invalidLineToken2) &&
                !err.message.includes(readTok),
              `SDK create failed cleanly for ${tc.name}`,
            );
            await assert.rejects(
              () =>
                badSdk.invoke({
                  harness: "mcode",
                  model: "acme/shared-model",
                  workspace: "worktree",
                  prompt: "should-not-run",
                }),
              (err: unknown) =>
                isStarClientError(err) &&
                err.category === "config_conflict" &&
                err.code === tc.code,
              `SDK invoke failed cleanly for ${tc.name}`,
            );
            const cliRes = await runSourceCliCommand({
              cwd: ctx.repoDir,
              env: tc.env,
              args: [
                "invoke",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "worktree",
                "--prompt",
                "should-not-run",
              ],
            });
            assert.notEqual(cliRes.exitCode, 0, `CLI rejected ${tc.name}`);
            const combined = cliRes.stdout + cliRes.stderr;
            assert.ok(combined.includes(tc.code), `${tc.name}: ${combined}`);
            assert.equal(combined.includes(tokenA), false);
            assert.equal(combined.includes(invalidLineToken1), false);
            assert.equal(combined.includes(invalidLineToken2), false);
            assert.equal(combined.includes(readTok), false);

            assert.equal(countWorktreeDirs(), worktreeBeforeConflicts);
            assert.equal(
              (await sdkClean.listSessions({ allRepos: true })).items.length,
              expectedSessionsCount,
            );

            // Replay of existing requestId MUST succeed even under conflicting caller env!
            const replayFromBadEnv = await badSdk.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              requestId: "req-existing",
            });
            assert.equal(replayFromBadEnv.reused, true);
            assert.equal(
              replayFromBadEnv.session.sessionId,
              existingCreated.session.sessionId,
            );

            // Verify removed `localOnly` / `--local-only` is rejected even for invalid env combinations.
            await assert.rejects(
              () =>
                badSdk.createSession({
                  harness: "mcode",
                  model: "acme/shared-model",
                  workspace: "inherit",
                  localOnly: true,
                } as unknown as Parameters<typeof badSdk.createSession>[0]),
              (err: unknown) =>
                isStarClientError(err) &&
                err.code === "ARCHIVE_OVERRIDE_FORBIDDEN",
            );

            const localBypassCli = await runSourceCliCommand({
              cwd: ctx.repoDir,
              env: tc.env,
              args: [
                "create",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "inherit",
                "--local-only",
              ],
            });
            assert.equal(localBypassCli.exitCode, 2);
          }

          assert.equal(countWorktreeDirs(), worktreeBeforeConflicts);
          assert.equal(
            (await sdkClean.listSessions({ allRepos: true })).items.length,
            expectedSessionsCount,
          );

          // Direction B paired caller vs local-only daemon degrades to local_only with archiveNotice (`queued: false`).
          const dirBEnv = {
            ...ctx.env,
            STAR_HUB_INGEST_URL: hubA,
            STAR_HUB_INGEST_TOKEN: tokenA,
          };
          const dirBSdk = createStarClient({ cwd: ctx.repoDir, env: dirBEnv });
          const dirBSession = await dirBSdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          assert.equal(dirBSession.session.archiveMode, "local_only");
          assert.equal(
            dirBSession.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(dirBSession.archiveNotice?.queued, false);
          assert.equal(dirBSession.archiveNotice?.callerHubUrl, hubA);
          assert.equal(dirBSession.archiveNotice?.nodeHubUrl, undefined);
          assert.equal(
            dirBSession.archiveNotice?.message.includes(tokenA),
            false,
          );
          const dirBCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: dirBEnv,
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt",
              "degraded-dir-b",
            ],
          });
          assert.equal(dirBCli.exitCode, 0, dirBCli.stderr);
          assert.equal(dirBCli.stdout.includes(tokenA), false);
          assert.equal(dirBCli.stderr.includes(tokenA), false);
          const dirBCliData = (
            JSON.parse(dirBCli.stdout) as {
              readonly data: {
                readonly sessionId: string;
                readonly archiveMode: string;
                readonly archiveNotice?: {
                  readonly code: string;
                  readonly queued: boolean;
                  readonly callerHubUrl?: string;
                };
              };
            }
          ).data;
          assert.equal(dirBCliData.archiveMode, "local_only");
          assert.equal(
            dirBCliData.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(dirBCliData.archiveNotice?.queued, false);
          assert.equal(dirBCliData.archiveNotice?.callerHubUrl, hubA);
          expectedSessionsCount += 2;
          await dirBSdk.closeSession({
            sessionId: dirBSession.session.sessionId,
          });
          await dirBSdk.closeSession({ sessionId: dirBCliData.sessionId });

          // 4. Write unapplied config.json on disk -> UNAPPLIED_NODE_CONFIG blocks new default session,
          // while list/status/send/doctor/daemon-status/gc continue working!
          const actualNodeId = (await sdkClean.getDaemonStatus()).nodeId;
          writeNodeConfigAtomic(realpathSync(ctx.stateDir), {
            schemaVersion: 2,
            nodeId: actualNodeId,
            hub: {
              url: hubA,
              ingestToken: tokenA,
              updatedAt: new Date().toISOString(),
            },
            paused: false,
            updatedAt: new Date().toISOString(),
          });

          const cliUnapplied = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
            ],
          });
          assert.notEqual(cliUnapplied.exitCode, 0);
          assert.match(
            cliUnapplied.stdout + cliUnapplied.stderr,
            /UNAPPLIED_NODE_CONFIG/u,
          );

          for (const unblockedArgs of [
            ["list"],
            ["status", existingCreated.session.sessionId],
            ["doctor"],
            ["daemon", "status"],
            ["gc"],
            [
              "send",
              existingCreated.session.sessionId,
              "--prompt",
              "still-works-during-conflict",
            ],
          ] as const) {
            const okRes = await runSourceCliCommand({
              cwd: ctx.repoDir,
              env: ctx.env,
              args: [...unblockedArgs],
            });
            assert.equal(
              okRes.exitCode,
              0,
              `Expected ${unblockedArgs.join(" ")} to remain unblocked: ${okRes.stderr}`,
            );
          }

          // Corrupt config.json -> NODE_CONFIG_CORRUPT, still bypassed by `--local-only` & repaired by `setup`.
          writeFileSync(
            path.join(ctx.stateDir, "config.json"),
            "{not valid json",
            "utf8",
          );
          const corruptCreateCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
            ],
          });
          assert.notEqual(corruptCreateCli.exitCode, 0);
          assert.match(
            corruptCreateCli.stdout + corruptCreateCli.stderr,
            /NODE_CONFIG_CORRUPT/u,
          );

          // Repair corrupt config via `star setup --no-hub`, then create a local_only worktree session
          // and confirm conflicting caller env degrades cleanly to local_only with archiveNotice!
          const noHubRepair = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["setup", "--no-hub"],
          });
          assert.equal(noHubRepair.exitCode, 0, noHubRepair.stderr);

          const localCreateCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: {
              ...ctx.env,
              STAR_HUB_INGEST_URL: hubB,
              STAR_HUB_INGEST_TOKEN: tokenB,
            },
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "worktree",
              "--request-id",
              "req-cli-local-bypass",
            ],
          });
          assert.equal(
            localCreateCli.exitCode,
            0,
            localCreateCli.stderr || localCreateCli.stdout,
          );
          const localCreatedPayload = (
            JSON.parse(localCreateCli.stdout) as {
              readonly data: {
                readonly sessionId: string;
                readonly archiveMode: string;
                readonly archiveHubUrl?: string;
                readonly archiveNotice?: {
                  readonly code: string;
                  readonly queued: boolean;
                };
              };
            }
          ).data;
          assert.equal(localCreatedPayload.archiveMode, "local_only");
          assert.equal(localCreatedPayload.archiveHubUrl, undefined);
          assert.equal(
            localCreatedPayload.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(localCreatedPayload.archiveNotice?.queued, false);

          // Subsequent `send` succeeds permanently in local_only mode.
          const localSendCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "send",
              localCreatedPayload.sessionId,
              "--prompt",
              "follow-up-local",
            ],
          });
          assert.equal(
            localSendCli.exitCode,
            0,
            localSendCli.stderr || localSendCli.stdout,
          );
          assert.match(localSendCli.stdout, /continued-local-reply/u);

          // Conflicting caller env STILL enforces `INVALID_CWD`.
          const conflictSdkInvalidCwd = createStarClient({
            cwd: ctx.repoDir,
            env: {
              ...ctx.env,
              STAR_HUB_INGEST_URL: hubB,
              STAR_HUB_INGEST_TOKEN: tokenB,
            },
          });
          await assert.rejects(
            () =>
              conflictSdkInvalidCwd.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                cwd: path.join(ctx.rootDir, "does-not-exist"),
              }),
            (err: unknown) =>
              isStarClientError(err) && err.code === "INVALID_CWD",
          );

          // Repair / configure `star setup --hub-url <offline>`:
          // Effective Hub offline MUST still accept local execution and enqueue outbox!
          const setupOfflineRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            stdin: `${tokenA}\n`,
            args: ["setup", "--hub-url", offlineHubUrl, "--token-stdin"],
          });
          assert.equal(setupOfflineRes.exitCode, 0, setupOfflineRes.stderr);

          const hubInvokeOffline = await sdkClean.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "resilient-under-unreachable-hub",
          });
          assert.equal(hubInvokeOffline.session.archiveMode, "hub");
          assert.equal(hubInvokeOffline.session.archiveHubUrl, offlineHubUrl);
          assert.equal(hubInvokeOffline.turn.status, "completed");

          // Mismatched token fingerprint for the SAME URL degrades to local_only with archiveNotice!
          const mismatchOfflineSdk = createStarClient({
            cwd: ctx.repoDir,
            env: {
              ...ctx.env,
              STAR_HUB_INGEST_URL: offlineHubUrl,
              STAR_HUB_INGEST_TOKEN: tokenB,
            },
          });
          const mismatchOfflineCreated = await mismatchOfflineSdk.createSession(
            {
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
            },
          );
          assert.equal(
            mismatchOfflineCreated.session.archiveMode,
            "local_only",
          );
          assert.equal(
            mismatchOfflineCreated.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(mismatchOfflineCreated.archiveNotice?.queued, false);

          // Switching straight to rejecting401Url while offlineHubUrl has unfinished work must be blocked.
          const blockedSwitch401 = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            stdin: `${tokenA}\n`,
            args: ["setup", "--hub-url", rejecting401Url, "--token-stdin"],
          });
          assert.equal(blockedSwitch401.exitCode, 1);
          assert.equal(
            (
              JSON.parse(blockedSwitch401.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "HUB_SWITCH_BLOCKED",
          );

          // Also verify a rejecting 401 Hub accepts local execution and degrades mismatched token fingerprints.
          const state401Dir = path.join(ctx.rootDir, "state-401");
          const sock401Path = path.join(
            path.dirname(ctx.env.STAR_SOCKET_PATH ?? ""),
            "s401.sock",
          );
          const env401 = {
            ...ctx.env,
            STAR_STATE_DIR: state401Dir,
            STAR_WORKTREES_DIR: path.join(ctx.rootDir, "worktrees-401"),
            STAR_SOCKET_PATH: sock401Path,
          };
          const setup401Res = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: env401,
            stdin: `${tokenA}\n`,
            args: ["setup", "--hub-url", rejecting401Url, "--token-stdin"],
          });
          assert.equal(setup401Res.exitCode, 0, setup401Res.stderr);
          const sdk401 = createStarClient({ cwd: ctx.repoDir, env: env401 });
          try {
            const hubInvoke401 = await sdk401.invokeAndWait({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              prompt: "resilient-under-401-hub",
            });
            assert.equal(hubInvoke401.session.archiveMode, "hub");
            assert.equal(hubInvoke401.session.archiveHubUrl, rejecting401Url);
            assert.equal(hubInvoke401.turn.status, "completed");

            const mismatch401Sdk = createStarClient({
              cwd: ctx.repoDir,
              env: {
                ...env401,
                STAR_HUB_INGEST_URL: rejecting401Url,
                STAR_HUB_INGEST_TOKEN: tokenB,
              },
            });
            const mismatch401Created = await mismatch401Sdk.createSession({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
            });
            assert.equal(mismatch401Created.session.archiveMode, "local_only");
            assert.equal(
              mismatch401Created.archiveNotice?.code,
              "ARCHIVE_DESTINATION_CONFLICT",
            );
            assert.equal(mismatch401Created.archiveNotice?.queued, false);
            await sdk401.closeSession({
              sessionId: hubInvoke401.session.sessionId,
            });
          } finally {
            await sdk401.stopDaemon().catch(() => {});
          }

          // Close existing session cleanly, then test Direction A (`ephemeral_env` daemon + clean caller).
          await sdkClean.closeSession({
            sessionId: existingCreated.session.sessionId,
          });
          await ctx.stopDaemonGracefully();
          rmSync(path.join(ctx.stateDir, "config.json"), { force: true });

          const ephemEnv = {
            ...ctx.env,
            STAR_HUB_INGEST_URL: hubA,
            STAR_HUB_INGEST_TOKEN: tokenA,
          };
          const ephemSdk = createStarClient({
            cwd: ctx.repoDir,
            env: ephemEnv,
          });
          const ephemCreated = await ephemSdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "ephem-match-ok",
          });
          assert.equal(ephemCreated.session.archiveMode, "hub");
          assert.equal(ephemCreated.session.archiveHubUrl, hubA);
          // Ephemeral Hub URL and token must NEVER be persisted into config.json.
          const diskAfterEphem = readNodeConfig(realpathSync(ctx.stateDir));
          assert.equal(diskAfterEphem.kind, "ok");
          if (diskAfterEphem.kind === "ok") {
            assert.equal(diskAfterEphem.config.hub, null);
            assert.equal(diskAfterEphem.config.paused, false);
          }

          // Direction A: Clean caller (`ctx.env`) against `ephemeral_env` daemon degrades to local_only with archiveNotice!
          const dirALocalSdk = await sdkClean.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          assert.equal(dirALocalSdk.session.archiveMode, "local_only");
          assert.equal(
            dirALocalSdk.archiveNotice?.code,
            "ARCHIVE_DESTINATION_CONFLICT",
          );
          assert.equal(dirALocalSdk.archiveNotice?.queued, false);

          // Cold-start CLI/SDK node_id_conflict on config.json -> 409 NODE_CONFIG_CORRUPT (even with single-env var), repaired by setup.
          const daemonInfo = await sdkClean.getDaemonStatus();
          assert.notEqual(daemonInfo.nodeId, "node-conflicting-cold-cli");
          await ctx.stopDaemonGracefully();
          writeNodeConfigAtomic(realpathSync(ctx.stateDir), {
            schemaVersion: 2,
            nodeId: "node-conflicting-cold-cli",
            hub: {
              url: hubA,
              ingestToken: tokenA,
              updatedAt: new Date().toISOString(),
            },
            paused: false,
            updatedAt: new Date().toISOString(),
          });
          await assert.rejects(
            () =>
              sdkClean.createSession({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "config_conflict" &&
              err.code === "NODE_CONFIG_CORRUPT",
          );
          const halfEnvConflictSdk = createStarClient({
            cwd: ctx.repoDir,
            env: { ...ctx.env, STAR_HUB_INGEST_URL: hubA },
          });
          await assert.rejects(
            () =>
              halfEnvConflictSdk.invoke({
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                prompt: "should-report-corrupt-first",
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "config_conflict" &&
              err.code === "NODE_CONFIG_CORRUPT",
          );

          const repairConflictSetup = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["setup", "--no-hub"],
          });
          assert.equal(
            repairConflictSetup.exitCode,
            0,
            repairConflictSetup.stderr,
          );

          // Close remaining open sessions cleanly so resident ACP workers exit before harness teardown.
          const openList = await sdkClean.listSessions({ allRepos: true });
          for (const item of openList.items) {
            if (item.lifecycle !== "closed") {
              await sdkClean.closeSession({ sessionId: item.sessionId });
            }
          }
          // Daemon started with invalid STAR_HUB_INGEST_TOKEN -> `doctor` stays leak-free,
          // default `create` rejects with INVALID_HUB_INGEST_TOKEN.
          await ctx.stopDaemonGracefully();
          rmSync(path.join(ctx.stateDir, "config.json"), { force: true });
          const badTok1 = `${tokenA}_cli_bad_1`;
          const badTok2 = `${tokenA}_cli_bad_2`;
          const badDaemonCliEnv = {
            ...ctx.env,
            STAR_HUB_INGEST_URL: hubA,
            STAR_HUB_INGEST_TOKEN: `${badTok1}\n${badTok2}`,
          };
          const doctorBadTokenCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: badDaemonCliEnv,
            args: ["doctor"],
          });
          assert.equal(doctorBadTokenCli.exitCode, 0, doctorBadTokenCli.stderr);
          assert.equal(doctorBadTokenCli.stdout.includes(badTok1), false);
          assert.equal(doctorBadTokenCli.stdout.includes(badTok2), false);

          const badDaemonCreateCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: badDaemonCliEnv,
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
            ],
          });
          assert.notEqual(badDaemonCreateCli.exitCode, 0);
          const badDaemonCreateCombined =
            badDaemonCreateCli.stdout + badDaemonCreateCli.stderr;
          assert.match(badDaemonCreateCombined, /INVALID_HUB_INGEST_TOKEN/u);
          assert.equal(badDaemonCreateCombined.includes(badTok1), false);
          assert.equal(badDaemonCreateCombined.includes(badTok2), false);
        } finally {
          await new Promise<void>((resolve) =>
            rejecting401Server.close(() => resolve()),
          );
        }
      },
    );
  });

  void it("isolates all local-only canary artifacts (prompt, reply, tool, attachment, harness error, and 429 quota_snapshot) from two real temporary Hubs", async (t) => {
    const canaries = {
      prompt1: "CANARY_PROMPT_ONE_7f9a",
      prompt2: "CANARY_PROMPT_TWO_8b1c",
      reply1: "CANARY_REPLY_SECRET_2d4e",
      tool: "CANARY_TOOL_PAYLOAD_5f6a",
      attachment: "CANARY_ATTACHMENT_BYTES_9c0d",
      harnessErr: "CANARY_HARNESS_ERR_3e7b",
      quota429: "CANARY_429_QUOTA_ERR_4a2f",
    } as const;

    const startProxiedBuiltHub = async (label: string) => {
      const hubRoot = mkdtempSync(path.join(tmpdir(), `star-proxy-${label}-`));
      const dbPath = path.join(hubRoot, "hub.sqlite");
      const ingestToken = `ingest_${label}_token`;
      const readToken = `read_${label}_token`;
      const entry = fileURLToPath(import.meta.resolve("@star/api/server"));

      const child: ChildProcess = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", entry],
        {
          env: {
            ...process.env,
            PORT: "0",
            HOST: "127.0.0.1",
            STAR_HUB_DB_PATH: dbPath,
            STAR_HUB_INGEST_TOKEN: ingestToken,
            STAR_HUB_READ_TOKEN: readToken,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const realHubUrl = await new Promise<string>((resolve, reject) => {
        const rl = createInterface({ input: child.stdout! });
        const timer = setTimeout(
          () => reject(new Error(`Hub ${label} startup timeout: ${stderr}`)),
          15_000,
        );
        child.once("close", (code) => {
          clearTimeout(timer);
          rl.close();
          reject(new Error(`Hub ${label} exited (${String(code)}): ${stderr}`));
        });
        rl.on("line", (line) => {
          const match = /http:\/\/[^\s]+:\d+/u.exec(line);
          if (match !== null) {
            clearTimeout(timer);
            rl.close();
            resolve(match[0]);
          }
        });
      });

      const recordedIngestBodies: string[] = [];
      const proxy: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const bodyBuf = Buffer.concat(chunks);
          if ((req.url ?? "").includes("/ingest")) {
            recordedIngestBodies.push(bodyBuf.toString("utf8"));
          }
          const target = new URL(req.url ?? "/", realHubUrl);
          const upstream = httpRequest(
            target,
            { method: req.method, headers: req.headers },
            (upRes) => {
              res.writeHead(upRes.statusCode ?? 502, upRes.headers);
              upRes.pipe(res);
            },
          );
          upstream.on("error", (err) => {
            res.writeHead(502);
            res.end(err.message);
          });
          upstream.end(bodyBuf);
        });
      });
      await new Promise<void>((resolve) =>
        proxy.listen(0, "127.0.0.1", resolve),
      );
      const pAddr = proxy.address();
      assert.ok(pAddr !== null && typeof pAddr !== "string");
      const proxyUrl = `http://127.0.0.1:${String(pAddr.port)}`;

      const cleanup = async () => {
        proxy.closeAllConnections?.();
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await new Promise<void>((resolve) => {
            const tExit = setTimeout(() => {
              child.kill("SIGKILL");
              resolve();
            }, 3000);
            child.once("close", () => {
              clearTimeout(tExit);
              resolve();
            });
          });
        }
        rmSync(hubRoot, { recursive: true, force: true });
      };

      return {
        proxyUrl,
        realHubUrl,
        dbPath,
        ingestToken,
        readToken,
        recordedIngestBodies,
        cleanup,
      };
    };

    const hubA = await startProxiedBuiltHub("huba");
    const hubB = await startProxiedBuiltHub("hubb");
    try {
      await withIsolatedTestEnv(
        t,
        {
          installAgy: true,
          extraEnv: {
            STAR_HUB_SYNC_INTERVAL_MS: "100",
          },
          fakeConfig: {
            harnessVersion: "0.9.2",
            authenticated: true,
            quotaWindows: [
              {
                scope: "pool",
                pool: "3p",
                windowKey: "daily",
                remainingPercent: 84,
              },
            ],
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPromptIncludes: "archive-to-a",
                resultText: "LEGITIMATE_HUB_A_REPLY",
                usage: { inputTokens: 10, outputTokens: 12 },
              },
              {
                matchPromptIncludes: "archive-to-b",
                resultText: "LEGITIMATE_HUB_B_REPLY",
                usage: { inputTokens: 15, outputTokens: 18 },
              },
              {
                matchPromptIncludes: canaries.prompt1,
                updates: [
                  {
                    sessionUpdate: "tool_call",
                    toolCallId: "tc_local_canary",
                    title: `tool-${canaries.tool}`,
                    kind: "read",
                    status: "completed",
                    rawInput: { arg: canaries.tool },
                    rawOutput: { output: canaries.tool },
                  },
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "att_local_canary",
                    content: {
                      type: "resource",
                      resource: {
                        uri: "file:///local-canary.txt",
                        mimeType: "text/plain",
                        blob: Buffer.from(canaries.attachment, "utf8").toString(
                          "base64",
                        ),
                      },
                    },
                  },
                ],
                resultText: canaries.reply1,
                usage: { inputTokens: 20, outputTokens: 25 },
              },
              {
                matchPromptIncludes: canaries.prompt2,
                failTurn: {
                  rpcCode: -32000,
                  message: `Tool error: ${canaries.harnessErr}`,
                },
              },
              {
                matchPromptIncludes: "trigger-local-429-canary",
                failTurn: {
                  rpcCode: 429,
                  message: `429 Too Many Requests: ${canaries.quota429}`,
                },
              },
            ],
          },
        },
        async (ctx) => {
          // 1. Setup Hub A & run legitimate archiveable session A.
          const setupA = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            stdin: `${hubA.ingestToken}\n`,
            args: ["setup", "--hub-url", hubA.proxyUrl, "--token-stdin"],
          });
          assert.equal(setupA.exitCode, 0, setupA.stderr);

          const archiveARes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt",
              "archive-to-a",
            ],
          });
          assert.equal(archiveARes.exitCode, 0, archiveARes.stderr);
          const archiveAData = (
            JSON.parse(archiveARes.stdout) as {
              readonly data: { readonly sessionId: string };
            }
          ).data;

          // 2. Pause node reporting (`star setup --no-hub`) to run local-only canary session
          // with canary prompt/reply/tool/attachment + follow-up failure canary!
          const pauseSetup = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["setup", "--no-hub"],
          });
          assert.equal(pauseSetup.exitCode, 0, pauseSetup.stderr);

          const localInvokeRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "worktree",
              "--prompt",
              canaries.prompt1,
            ],
          });
          assert.equal(localInvokeRes.exitCode, 0, localInvokeRes.stderr);
          const localData = (
            JSON.parse(localInvokeRes.stdout) as {
              readonly data: { readonly sessionId: string };
            }
          ).data;

          const localSendFailRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["send", localData.sessionId, "--prompt", canaries.prompt2],
          });
          assert.notEqual(localSendFailRes.exitCode, 0);

          // 3. Run second local-only session triggering 429 quota error canary!
          const local429Res = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt",
              "trigger-local-429-canary",
            ],
          });
          assert.notEqual(local429Res.exitCode, 0);

          // Re-enable Hub A reporting: existing local-only sessions MUST remain strictly local and never backfill.
          const resumeSetup = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            stdin: `${hubA.ingestToken}\n`,
            args: ["setup", "--hub-url", hubA.proxyUrl, "--token-stdin"],
          });
          assert.equal(resumeSetup.exitCode, 0, resumeSetup.stderr);

          // Verify local `quota`, `ledger`, `transcript`, and `doctor` all see local data before refresh.
          const localQuotaBeforeRefresh = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["quota"],
          });
          assert.equal(localQuotaBeforeRefresh.exitCode, 0);
          assert.ok(localQuotaBeforeRefresh.stdout.includes(canaries.quota429));

          const localLedgerCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["ledger", localData.sessionId],
          });
          assert.equal(localLedgerCli.exitCode, 0, localLedgerCli.stderr);
          assert.ok(localLedgerCli.stdout.includes(localData.sessionId));

          // 4. Refresh node probe & inspect local transcript + doctor.
          const quotaCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["quota", "--refresh"],
          });
          assert.equal(quotaCli.exitCode, 0, quotaCli.stderr);
          const doctorCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["doctor"],
          });
          assert.equal(doctorCli.exitCode, 0, doctorCli.stderr);
          const localTranscriptCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["transcript", localData.sessionId],
          });
          assert.equal(localTranscriptCli.exitCode, 0);
          const transcriptEnvelope = JSON.parse(localTranscriptCli.stdout) as {
            readonly data: {
              readonly items: readonly {
                readonly entryId: string;
                readonly attachment?: { readonly attachmentId: string };
              }[];
            };
          };
          const localEntriesText: string[] = [];
          const attachmentIds: string[] = [];
          for (const item of transcriptEnvelope.data.items) {
            const entryRes = await runSourceCliCommand({
              cwd: ctx.repoDir,
              env: ctx.env,
              args: ["entry", item.entryId],
            });
            assert.equal(entryRes.exitCode, 0);
            localEntriesText.push(entryRes.stdout);
            if (item.attachment !== undefined) {
              attachmentIds.push(item.attachment.attachmentId);
            }
          }
          const combinedLocalEntries = localEntriesText.join("\n");
          assert.ok(combinedLocalEntries.includes(canaries.prompt1));
          assert.ok(combinedLocalEntries.includes(canaries.reply1));
          assert.ok(combinedLocalEntries.includes(canaries.tool));
          assert.ok(combinedLocalEntries.includes(canaries.prompt2));
          assert.ok(
            (localSendFailRes.stdout + localSendFailRes.stderr).includes(
              canaries.harnessErr,
            ),
          );
          assert.ok(attachmentIds.length > 0);
          const attOut = path.join(ctx.rootDir, "local-canary-att.txt");
          const attRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["attachment", attachmentIds[0]!, "--out", attOut],
          });
          assert.equal(attRes.exitCode, 0, attRes.stderr);
          assert.equal(readFileSync(attOut, "utf8"), canaries.attachment);
          const localStatusCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["status", localData.sessionId],
          });
          assert.equal(localStatusCli.exitCode, 0);
          assert.ok(localStatusCli.stdout.includes(canaries.harnessErr));

          // 5. Close Hub A session and wait for Hub A drain before switching to Hub B.
          const closeARes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["close", archiveAData.sessionId],
          });
          assert.equal(closeARes.exitCode, 0, closeARes.stderr);
          const hubADrainDeadline = Date.now() + 12_000;
          let hubADrained = false;
          while (Date.now() < hubADrainDeadline) {
            const diagA = await ctx.readDiagnostics();
            const resA = await fetch(
              `${hubA.realHubUrl}/api/v2/sessions/${archiveAData.sessionId}`,
              { headers: { authorization: `Bearer ${hubA.readToken}` } },
            );
            if (resA.status === 200) {
              const detailA = (await resA.json()) as {
                readonly session: { readonly lifecycle: string };
              };
              if (
                diagA?.outbox.pendingCount === 0 &&
                detailA.session.lifecycle === "closed"
              ) {
                hubADrained = true;
                break;
              }
            }
            await new Promise((r) => setTimeout(r, 60));
          }
          assert.equal(
            hubADrained,
            true,
            "Expected Hub A session to close and drain before switching to Hub B",
          );

          const setupB = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            stdin: `${hubB.ingestToken}\n`,
            args: ["setup", "--hub-url", hubB.proxyUrl, "--token-stdin"],
          });
          assert.equal(setupB.exitCode, 0, setupB.stderr);

          const archiveBRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt",
              "archive-to-b",
            ],
          });
          assert.equal(archiveBRes.exitCode, 0, archiveBRes.stderr);
          const archiveBData = (
            JSON.parse(archiveBRes.stdout) as {
              readonly data: { readonly sessionId: string };
            }
          ).data;

          await ctx.stopDaemonGracefully();
          const restartedSdk = createStarClient({
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          const restartQuotaCli = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            args: ["quota", "--refresh"],
          });
          assert.equal(restartQuotaCli.exitCode, 0, restartQuotaCli.stderr);

          // Wait until both Hub A & Hub B have received their sessions and local outbox is empty.
          const drainDeadline = Date.now() + 12_000;
          let synced = false;
          while (Date.now() < drainDeadline) {
            const diag = await ctx.readDiagnostics();
            const resA = await fetch(`${hubA.realHubUrl}/api/v2/sessions`, {
              headers: { authorization: `Bearer ${hubA.readToken}` },
            });
            const resB = await fetch(`${hubB.realHubUrl}/api/v2/sessions`, {
              headers: { authorization: `Bearer ${hubB.readToken}` },
            });
            const bodyA = (await resA.json()) as {
              readonly items: readonly { readonly sessionId: string }[];
            };
            const bodyB = (await resB.json()) as {
              readonly items: readonly { readonly sessionId: string }[];
            };
            if (
              diag?.outbox.pendingCount === 0 &&
              bodyA.items.some((s) => s.sessionId === archiveAData.sessionId) &&
              bodyB.items.some((s) => s.sessionId === archiveBData.sessionId)
            ) {
              synced = true;
              break;
            }
            await new Promise((r) => setTimeout(r, 80));
          }
          assert.equal(
            synced,
            true,
            "Expected both Hubs to receive archiveable sessions and drain outbox",
          );

          // 6. Inspect ALL HTTP APIs + HTTP request bodies + SQLite tables on BOTH Hubs -> ZERO canary leakage!
          const allCanaryStrings: readonly string[] = [
            ...Object.values(canaries),
            Buffer.from(canaries.attachment, "utf8").toString("base64"),
            localData.sessionId,
          ];
          for (const hub of [hubA, hubB]) {
            const apiTexts: string[] = [...hub.recordedIngestBodies];
            const authHeaders = {
              authorization: `Bearer ${hub.readToken}`,
            };
            for (const route of [
              "/api/v2/diagnostics",
              "/api/v2/nodes",
              "/api/v2/models",
              "/api/v2/sessions",
              "/api/v2/export/jsonl",
            ]) {
              const r = await fetch(`${hub.realHubUrl}${route}`, {
                headers: authHeaders,
              });
              assert.equal(r.status, 200, route);
              apiTexts.push(await r.text());
            }

            const sessionsPayload = JSON.parse(
              apiTexts[apiTexts.length - 2]!,
            ) as {
              readonly items: readonly { readonly sessionId: string }[];
            };
            for (const s of sessionsPayload.items) {
              const detailRes = await fetch(
                `${hub.realHubUrl}/api/v2/sessions/${encodeURIComponent(s.sessionId)}`,
                { headers: authHeaders },
              );
              assert.equal(detailRes.status, 200);
              const detailText = await detailRes.text();
              apiTexts.push(detailText);
              const detailJson = JSON.parse(detailText) as {
                readonly turnsCount: number;
              };
              const turnsRes = await fetch(
                `${hub.realHubUrl}/api/v2/sessions/${encodeURIComponent(s.sessionId)}/turns?limit=1000`,
                { headers: authHeaders },
              );
              assert.equal(turnsRes.status, 200);
              const turnsText = await turnsRes.text();
              apiTexts.push(turnsText);
              const turnsJson = JSON.parse(turnsText) as {
                readonly items: readonly { readonly turnId: string }[];
              };
              assert.equal(turnsJson.items.length, detailJson.turnsCount);
              for (const subRoute of [
                "tools?limit=1000",
                "ledger?limit=1000",
                "milestones?afterSeq=0",
                "transcript?limit=1000",
              ]) {
                const subRes = await fetch(
                  `${hub.realHubUrl}/api/v2/sessions/${encodeURIComponent(s.sessionId)}/${subRoute}`,
                  { headers: authHeaders },
                );
                assert.equal(subRes.status, 200);
                apiTexts.push(await subRes.text());
              }
              for (const trn of turnsJson.items) {
                const trnRes = await fetch(
                  `${hub.realHubUrl}/api/v2/turns/${encodeURIComponent(trn.turnId)}`,
                  { headers: authHeaders },
                );
                assert.equal(trnRes.status, 200);
                apiTexts.push(await trnRes.text());
              }
            }

            // Dump all Hub SQLite tables completely.
            const hdb = new DatabaseSync(hub.dbPath, { readOnly: true });
            const tables = hdb
              .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
              )
              .all() as { readonly name: string }[];
            for (const tbl of tables) {
              apiTexts.push(
                JSON.stringify(
                  hdb.prepare(`SELECT * FROM "${tbl.name}"`).all(),
                ),
              );
            }
            hdb.close();

            const corpus = apiTexts.join("\n");
            for (const canary of allCanaryStrings) {
              assert.equal(
                corpus.includes(canary),
                false,
                `Canary '${canary}' leaked to Hub!`,
              );
            }
          }

          // Positive check: Hub A has LEGITIMATE_HUB_A_REPLY + quota windows, Hub B has LEGITIMATE_HUB_B_REPLY + quota windows.
          const hubAExport = await (
            await fetch(`${hubA.realHubUrl}/api/v2/export/jsonl`, {
              headers: { authorization: `Bearer ${hubA.readToken}` },
            })
          ).text();
          const hubBExport = await (
            await fetch(`${hubB.realHubUrl}/api/v2/export/jsonl`, {
              headers: { authorization: `Bearer ${hubB.readToken}` },
            })
          ).text();
          assert.ok(hubAExport.includes("LEGITIMATE_HUB_A_REPLY"));
          assert.equal(hubAExport.includes("LEGITIMATE_HUB_B_REPLY"), false);
          assert.ok(hubBExport.includes("LEGITIMATE_HUB_B_REPLY"));
          assert.equal(hubBExport.includes("LEGITIMATE_HUB_A_REPLY"), false);

          const hubBNodes = (await (
            await fetch(`${hubB.realHubUrl}/api/v2/nodes`, {
              headers: { authorization: `Bearer ${hubB.readToken}` },
            })
          ).json()) as {
            readonly items: readonly { readonly nodeId: string }[];
          };
          const nodeIdB = hubBNodes.items[0]?.nodeId;
          assert.ok(nodeIdB !== undefined);
          const hubBNodeDetail = (await (
            await fetch(
              `${hubB.realHubUrl}/api/v2/nodes/${encodeURIComponent(nodeIdB)}`,
              { headers: { authorization: `Bearer ${hubB.readToken}` } },
            )
          ).json()) as {
            readonly quotaSnapshots: readonly { readonly harness: string }[];
          };
          assert.ok(hubBNodeDetail.quotaSnapshots.length > 0);
          assert.equal(
            JSON.stringify(hubBNodeDetail).includes(canaries.quota429),
            false,
          );

          const remainingSessions = await restartedSdk.listSessions({
            allRepos: true,
          });
          for (const item of remainingSessions.items) {
            if (item.lifecycle !== "closed") {
              await restartedSdk.closeSession({ sessionId: item.sessionId });
            }
          }
        },
      );
    } finally {
      await hubA.cleanup();
      await hubB.cleanup();
    }
  });

  void it("suspends background outbox sync and preserves hub_sync_state during corrupt-config startup across ephemeral and clean terminals until setup repairs config", async (t) => {
    const hubToken = "tok_corrupt_resume";
    let rejectWith503 = false;
    let ingestBatchCount = 0;
    const ackedSessionIds = new Set<string>();

    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        if (req.url === "/api/v2/ingest/batch" && req.method === "POST") {
          ingestBatchCount += 1;
          if (rejectWith503) {
            res.writeHead(503, {
              "content-type": "text/plain",
              "x-star-archive-protocol": "2",
            });
            res.end("temporary maintenance");
            return;
          }
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            readonly blobs: readonly { readonly blobHash: string }[];
            readonly attachments: readonly {
              readonly attachmentId: string;
              readonly sha256?: string;
            }[];
            readonly sessions: readonly {
              readonly factHash: string;
              readonly session: { readonly sessionId: string };
            }[];
            readonly turns: readonly {
              readonly factHash: string;
              readonly turn: { readonly turnId: string };
            }[];
            readonly transcriptEntries: readonly {
              readonly factHash: string;
              readonly entry: { readonly entryId: string };
            }[];
            readonly toolCalls: readonly {
              readonly factHash: string;
              readonly toolCall: { readonly toolCallId: string };
            }[];
            readonly milestones: readonly {
              readonly factHash: string;
              readonly milestone: { readonly milestoneId: string };
            }[];
            readonly usageLedger: readonly {
              readonly factHash: string;
              readonly entry: { readonly ledgerId: string };
            }[];
            readonly quotaSnapshots: readonly {
              readonly snapshotId: string;
            }[];
          };
          for (const s of body.sessions) {
            ackedSessionIds.add(s.session.sessionId);
          }
          res.writeHead(200, {
            "content-type": "application/json",
            "x-star-archive-protocol": "2",
          });
          res.end(
            JSON.stringify({
              acked: [
                ...body.blobs.map((b) => ({
                  factKind: "blob",
                  factId: b.blobHash,
                  factHash: b.blobHash,
                })),
                ...body.attachments.map((a) => ({
                  factKind: "attachment",
                  factId: a.attachmentId,
                  factHash: a.sha256 ?? a.attachmentId,
                })),
                ...body.sessions.map((s) => ({
                  factKind: "session",
                  factId: s.session.sessionId,
                  factHash: s.factHash,
                })),
                ...body.turns.map((trn) => ({
                  factKind: "turn",
                  factId: trn.turn.turnId,
                  factHash: trn.factHash,
                })),
                ...body.transcriptEntries.map((e) => ({
                  factKind: "transcript_entry",
                  factId: e.entry.entryId,
                  factHash: e.factHash,
                })),
                ...body.toolCalls.map((tc) => ({
                  factKind: "tool_call",
                  factId: tc.toolCall.toolCallId,
                  factHash: tc.factHash,
                })),
                ...body.milestones.map((m) => ({
                  factKind: "milestone",
                  factId: m.milestone.milestoneId,
                  factHash: m.factHash,
                })),
                ...body.usageLedger.map((u) => ({
                  factKind: "usage_ledger",
                  factId: u.entry.ledgerId,
                  factHash: u.factHash,
                })),
                ...body.quotaSnapshots.map((q) => ({
                  factKind: "quota_snapshot",
                  factId: q.snapshotId,
                  factHash: q.snapshotId,
                })),
              ],
              unconfirmed: [],
              conflicts: [],
            }),
          );
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const addr = server.address();
      assert.ok(addr !== null && typeof addr !== "string");
      const hubUrl = `http://127.0.0.1:${String(addr.port)}`;

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_SYNC_INTERVAL_MS: "50",
          },
          fakeConfig: {
            harnessVersion: "0.9.3",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["medium"],
                defaultEffort: "medium",
                enabled: true,
              },
            ],
            turns: [
              {
                resultText: "corrupt-resume-ok",
                usage: { inputTokens: 2, outputTokens: 2 },
              },
            ],
          },
        },
        async (ctx) => {
          const setupRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            stdin: `${hubToken}\n`,
            args: ["setup", "--hub-url", hubUrl, "--token-stdin"],
          });
          assert.equal(setupRes.exitCode, 0, setupRes.stderr);

          const sdkClean = createStarClient({
            cwd: ctx.repoDir,
            env: ctx.env,
          });
          const first = await sdkClean.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "initial-sync-ok",
          });
          assert.equal(first.turn.status, "completed");

          const firstSyncDeadline = Date.now() + 5000;
          while (
            !ackedSessionIds.has(first.session.sessionId) &&
            Date.now() < firstSyncDeadline
          ) {
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.equal(ackedSessionIds.has(first.session.sessionId), true);

          // Simulate temporary Hub outage so a second session stays pending in outbox,
          // while hub_sync_state already has a valid prior sync history (auth_state = "ok").
          rejectWith503 = true;
          const second = await sdkClean.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "queued-before-corrupt-reboot",
          });
          assert.equal(second.turn.status, "completed");

          await sdkClean.closeSession({ sessionId: first.session.sessionId });
          await sdkClean.closeSession({ sessionId: second.session.sessionId });
          await ctx.stopDaemonGracefully();

          // Hub comes back online, but disk config.json is now corrupt!
          rejectWith503 = false;
          ingestBatchCount = 0;
          const configPath = path.join(
            realpathSync(ctx.stateDir),
            "config.json",
          );
          writeFileSync(configPath, "{ corrupt on restart", "utf8");

          // Counterexample 3a: Corrupt startup WITH ephemeral STAR_HUB_* env must send ZERO batches.
          const ephemDaemonSdk = createStarClient({
            cwd: ctx.repoDir,
            env: {
              ...ctx.env,
              STAR_HUB_INGEST_URL: hubUrl,
              STAR_HUB_INGEST_TOKEN: hubToken,
            },
          });
          const started3a = await ephemDaemonSdk.startDaemon();
          assert.equal(started3a.running, true);
          assert.equal(started3a.config.configState, "corrupt");
          await new Promise((r) => setTimeout(r, 250));
          assert.equal(
            ingestBatchCount,
            0,
            "Corrupt startup with ephemeral env must never upload to Hub",
          );

          await ctx.stopDaemonGracefully();

          // Counterexample 3b: Corrupt startup WITH clean env must NOT overwrite hub_sync_state to missing_token.
          const started3b = await sdkClean.startDaemon();
          assert.equal(started3b.running, true);
          assert.equal(started3b.config.configState, "corrupt");
          await new Promise((r) => setTimeout(r, 250));
          assert.equal(ingestBatchCount, 0);

          const inspectDb = new DatabaseSync(
            path.join(realpathSync(ctx.stateDir), "star.sqlite"),
            { readOnly: true },
          );
          const syncRow = inspectDb
            .prepare(
              "SELECT auth_state, last_sync_at FROM hub_sync_state WHERE target_hub_url = ?",
            )
            .get(hubUrl) as
            | {
                readonly auth_state: string;
                readonly last_sync_at: string | null;
              }
            | undefined;
          const pendingRows = inspectDb
            .prepare("SELECT COUNT(*) AS cnt FROM outbox")
            .get() as { readonly cnt: number };
          inspectDb.close();

          assert.ok(syncRow !== undefined);
          assert.notEqual(syncRow.auth_state, "missing_token");
          assert.ok(syncRow.last_sync_at !== null);
          assert.ok(pendingRows.cnt > 0);

          // Repair via `star setup --hub-url ... --token-stdin` -> hot-applies to running daemon, wakes OutboxSyncer, and drains backlog!
          const repairRes = await runSourceCliCommand({
            cwd: ctx.repoDir,
            env: ctx.env,
            stdin: `${hubToken}\n`,
            args: ["setup", "--hub-url", hubUrl, "--token-stdin"],
          });
          assert.equal(repairRes.exitCode, 0, repairRes.stderr);
          assert.equal(
            (
              JSON.parse(repairRes.stdout) as {
                readonly data: { readonly appliedToDaemon: boolean };
              }
            ).data.appliedToDaemon,
            true,
          );

          const resumeDeadline = Date.now() + 5000;
          while (
            !ackedSessionIds.has(second.session.sessionId) &&
            Date.now() < resumeDeadline
          ) {
            await new Promise((r) => setTimeout(r, 30));
          }
          assert.equal(
            ackedSessionIds.has(second.session.sessionId),
            true,
            "Expected repaired config + applyPersistedConfig to wake OutboxSyncer and flush pending session",
          );
        },
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  void it("archives persistently to Hub A while STAR_HUB_READ_URL/STAR_HUB_READ_TOKEN target isolated Hub B without token cross-talk or unconfigured read errors", async (t) => {
    const startProxiedHub = async (label: string, dbDir: string) => {
      const ingestToken = `ingest_${label}_secret_token`;
      const readToken = `read_${label}_secret_token`;
      const hubEntry = fileURLToPath(import.meta.resolve("@star/api/server"));
      const hubProc = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", hubEntry],
        {
          env: {
            ...process.env,
            PORT: "0",
            HOST: "127.0.0.1",
            STAR_HUB_DB_PATH: path.join(dbDir, `hub-${label}.sqlite`),
            STAR_HUB_INGEST_TOKEN: ingestToken,
            STAR_HUB_READ_TOKEN: readToken,
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const realUrl = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Hub ${label} startup timeout`)),
          15_000,
        );
        const rl = createInterface({ input: hubProc.stdout });
        rl.on("line", (line) => {
          const m = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(line);
          if (m?.[1] !== undefined) {
            clearTimeout(timer);
            rl.close();
            resolve(m[1]);
          }
        });
      });

      const observedRequests: {
        readonly method: string;
        readonly url: string;
        readonly authorization?: string;
      }[] = [];

      const proxy = createServer((req, res) => {
        observedRequests.push({
          method: req.method ?? "GET",
          url: req.url ?? "/",
          ...(req.headers.authorization !== undefined
            ? { authorization: req.headers.authorization }
            : {}),
        });
        const target = new URL(req.url ?? "/", realUrl);
        const upstream = httpRequest(
          target,
          {
            method: req.method,
            headers: req.headers,
          },
          (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
          },
        );
        upstream.on("error", (err) => {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: err.message }));
        });
        req.pipe(upstream);
      });

      await new Promise<void>((resolve) =>
        proxy.listen(0, "127.0.0.1", resolve),
      );
      const addr = proxy.address();
      assert.ok(addr !== null && typeof addr !== "string");
      const proxyUrl = `http://127.0.0.1:${String(addr.port)}`;

      return {
        proxyUrl,
        realUrl,
        ingestToken,
        readToken,
        observedRequests,
        stop: async () => {
          await new Promise<void>((resolve) => proxy.close(() => resolve()));
          if (hubProc.exitCode === null && hubProc.signalCode === null) {
            hubProc.kill("SIGTERM");
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                hubProc.kill("SIGKILL");
                resolve();
              }, 3000);
              hubProc.once("exit", () => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
        },
      };
    };

    const hubRoot = mkdtempSync(path.join(tmpdir(), "star-dual-hub-"));
    const hubA = await startProxiedHub("a", hubRoot);
    const hubB = await startProxiedHub("b", hubRoot);
    t.after(async () => {
      await hubA.stop();
      await hubB.stop();
      rmSync(hubRoot, { recursive: true, force: true });
    });

    await withIsolatedTestEnv(
      t,
      {
        extraEnv: {
          STAR_HUB_SYNC_INTERVAL_MS: "50",
        },
        fakeConfig: {
          harnessVersion: "0.9.4",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["medium"],
              defaultEffort: "medium",
              enabled: true,
            },
          ],
          turns: [
            {
              resultText: "dual-hub-reply",
              usage: { inputTokens: 3, outputTokens: 5 },
            },
          ],
        },
      },
      async (ctx) => {
        const sameTerminalReadEnv = {
          ...ctx.env,
          STAR_HUB_READ_URL: hubB.proxyUrl,
          STAR_HUB_READ_TOKEN: hubB.readToken,
        };

        // 1. Without persisted config, starting daemon + doctor --no-refresh + CLI/SDK sessions
        // with STAR_HUB_READ_URL / STAR_HUB_READ_TOKEN (or read token alone) stays local_only with zero config errors.
        const startRes = await runSourceCliCommand({
          cwd: ctx.repoDir,
          env: sameTerminalReadEnv,
          args: ["daemon", "start"],
        });
        assert.equal(startRes.exitCode, 0, startRes.stderr);

        const passiveDoc = await runSourceCliCommand({
          cwd: ctx.repoDir,
          env: { ...ctx.env, STAR_HUB_READ_TOKEN: hubB.readToken },
          args: ["doctor", "--no-refresh"],
        });
        assert.equal(passiveDoc.exitCode, 0, passiveDoc.stderr);
        const passiveDocData = (
          JSON.parse(passiveDoc.stdout) as {
            readonly data: {
              readonly configReport?: {
                readonly callerEnv: {
                  readonly archiveMode: string;
                  readonly configError?: string;
                };
              };
            };
          }
        ).data;
        assert.equal(
          passiveDocData.configReport?.callerEnv.archiveMode,
          "local_only",
        );
        assert.equal(
          passiveDocData.configReport?.callerEnv.configError,
          undefined,
        );

        const unconfiguredCli = await runSourceCliCommand({
          cwd: ctx.repoDir,
          env: sameTerminalReadEnv,
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
        });
        assert.equal(unconfiguredCli.exitCode, 0, unconfiguredCli.stderr);
        const unconfiguredSid = (
          JSON.parse(unconfiguredCli.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly archiveMode: string;
            };
          }
        ).data;
        assert.equal(unconfiguredSid.archiveMode, "local_only");

        const readSdk = createStarClient({
          cwd: ctx.repoDir,
          env: sameTerminalReadEnv,
        });
        const unconfiguredSend = await readSdk.sendTurnAndWait({
          sessionId: unconfiguredSid.sessionId,
          prompt: "local-with-read-env",
        });
        assert.equal(unconfiguredSend.turn.status, "completed");
        assert.equal(hubA.observedRequests.length, 0);
        assert.equal(hubB.observedRequests.length, 0);

        // 2. Configure persistent archive destination to Hub A via `star setup --hub-url ... --token-stdin`.
        const setupRes = await runSourceCliCommand({
          cwd: ctx.repoDir,
          env: sameTerminalReadEnv,
          stdin: `${hubA.ingestToken}\n`,
          args: ["setup", "--hub-url", hubA.proxyUrl, "--token-stdin"],
        });
        assert.equal(setupRes.exitCode, 0, setupRes.stderr);

        // 3. In the same terminal (with STAR_HUB_READ_URL=B and STAR_HUB_READ_TOKEN=readB),
        // create sessions via both CLI and SDK: Hub A receives both, Hub B receives zero.
        const cliInvoke = await runSourceCliCommand({
          cwd: ctx.repoDir,
          env: sameTerminalReadEnv,
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--prompt",
            "cli-to-hub-a",
          ],
        });
        assert.equal(cliInvoke.exitCode, 0, cliInvoke.stderr);
        const cliData = (
          JSON.parse(cliInvoke.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly archiveMode: string;
              readonly archiveHubUrl?: string;
            };
          }
        ).data;
        assert.equal(cliData.archiveMode, "hub");
        assert.equal(cliData.archiveHubUrl, hubA.proxyUrl);

        const sdkInvoke = await readSdk.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "sdk-to-hub-a",
        });
        assert.equal(sdkInvoke.session.archiveMode, "hub");
        assert.equal(sdkInvoke.session.archiveHubUrl, hubA.proxyUrl);
        assert.equal(sdkInvoke.turn.status, "completed");

        // Also verify conflicting STAR_HUB_INGEST_* targeting Hub B degrades cleanly to local_only
        // with archiveNotice (`queued: false`), neither Hub A nor Hub B receives it, and subsequent
        // follow-up after restoring matching env stays local_only (never backfilled).
        const conflictCli = await runSourceCliCommand({
          cwd: ctx.repoDir,
          env: {
            ...sameTerminalReadEnv,
            STAR_HUB_INGEST_URL: hubB.proxyUrl,
            STAR_HUB_INGEST_TOKEN: hubB.ingestToken,
          },
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
        });
        assert.equal(conflictCli.exitCode, 0, conflictCli.stderr);
        const localOnlyData = (
          JSON.parse(conflictCli.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly archiveMode: string;
              readonly archiveNotice?: {
                readonly code: string;
                readonly queued: boolean;
                readonly callerHubUrl?: string;
                readonly nodeHubUrl?: string;
              };
            };
          }
        ).data;
        assert.equal(localOnlyData.archiveMode, "local_only");
        assert.equal(
          localOnlyData.archiveNotice?.code,
          "ARCHIVE_DESTINATION_CONFLICT",
        );
        assert.equal(localOnlyData.archiveNotice?.queued, false);
        assert.equal(localOnlyData.archiveNotice?.callerHubUrl, hubB.proxyUrl);
        assert.equal(localOnlyData.archiveNotice?.nodeHubUrl, hubA.proxyUrl);

        // Restoring matching env (or clean env) must keep the conflict-degraded session local_only.
        const followUpLocal = await readSdk.sendTurnAndWait({
          sessionId: localOnlyData.sessionId,
          prompt: "follow-up-after-conflict-aligned",
        });
        assert.equal(followUpLocal.turn.status, "completed");
        assert.equal(followUpLocal.session.archiveMode, "local_only");
        const followUpStatus = await readSdk.getSessionStatus({
          sessionId: localOnlyData.sessionId,
        });
        assert.equal(followUpStatus.archiveSync?.state, "local_only");

        // Follow-up on the earlier unconfigured local_only session also remains strictly local_only.
        const earlierLocalFollowUp = await readSdk.sendTurnAndWait({
          sessionId: unconfiguredSid.sessionId,
          prompt: "follow-up-on-earlier-local-session",
        });
        assert.equal(earlierLocalFollowUp.turn.status, "completed");
        assert.equal(earlierLocalFollowUp.session.archiveMode, "local_only");

        await readSdk.closeSession({ sessionId: cliData.sessionId });
        await readSdk.closeSession({ sessionId: sdkInvoke.session.sessionId });
        await readSdk.closeSession({ sessionId: localOnlyData.sessionId });
        await readSdk.closeSession({ sessionId: unconfiguredSid.sessionId });

        // Wait for Hub A to confirm both CLI and SDK sessions.
        const confirmDeadline = Date.now() + 8000;
        let hubASessionIds: string[] = [];
        while (Date.now() < confirmDeadline) {
          const res = await fetch(`${hubA.realUrl}/api/v2/sessions`, {
            headers: { authorization: `Bearer ${hubA.readToken}` },
          });
          if (res.status === 200) {
            const body = (await res.json()) as {
              readonly items: readonly { readonly sessionId: string }[];
            };
            hubASessionIds = body.items.map((item) => item.sessionId);
            if (
              hubASessionIds.includes(cliData.sessionId) &&
              hubASessionIds.includes(sdkInvoke.session.sessionId)
            ) {
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 40));
        }

        assert.equal(hubASessionIds.includes(cliData.sessionId), true);
        assert.equal(
          hubASessionIds.includes(sdkInvoke.session.sessionId),
          true,
        );
        assert.equal(hubASessionIds.includes(localOnlyData.sessionId), false);
        assert.equal(hubASessionIds.includes(unconfiguredSid.sessionId), false);

        // Hub B must receive ZERO requests from the node and hold ZERO sessions/nodes.
        assert.equal(hubB.observedRequests.length, 0);
        const hubBSessions = (await (
          await fetch(`${hubB.realUrl}/api/v2/sessions`, {
            headers: { authorization: `Bearer ${hubB.readToken}` },
          })
        ).json()) as { readonly items: readonly unknown[] };
        assert.equal(hubBSessions.items.length, 0);

        // Hub A ingest requests must strictly carry Hub A's ingest token, never Hub B's tokens.
        assert.ok(hubA.observedRequests.length > 0);
        for (const req of hubA.observedRequests) {
          assert.equal(req.authorization, `Bearer ${hubA.ingestToken}`);
          assert.notEqual(req.authorization, `Bearer ${hubB.readToken}`);
          assert.notEqual(req.authorization, `Bearer ${hubB.ingestToken}`);
        }
      },
    );
  });
});
