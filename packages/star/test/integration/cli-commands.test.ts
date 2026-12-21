import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  type IsolatedTestEnv,
  packageRoot,
  runSourceCliCommand,
  spawnCliProcess,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

async function waitForActiveWaiterTurnId(
  envCtx: IsolatedTestEnv,
  timeoutMs = 10_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(envCtx.socketPath)) {
      try {
        const daemonClient = await envCtx.getDaemonClient();
        const res = await daemonClient.v1.turns.waiters.$get();
        if (res.status === 200) {
          const payload = await res.json();
          const first = payload.turnIds[0];
          if (first !== undefined) {
            return first;
          }
        }
      } catch {
        // Retry until the daemon endpoint and active waiter are ready.
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for active turn waiter`,
  );
}

function parseStructuredData<T>(stdout: string): {
  readonly schemaVersion: string;
  readonly command: string;
  readonly outputMode: string;
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
} {
  return JSON.parse(stdout) as {
    readonly schemaVersion: string;
    readonly command: string;
    readonly outputMode: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: T;
  };
}

function assertContainsNoCostOrQuota(serialized: string): void {
  assert.equal(
    /"cost"\s*:/u.test(serialized),
    false,
    `Unexpected cost in ${serialized}`,
  );
  assert.equal(
    /"rawAmount"\s*:/u.test(serialized),
    false,
    `Unexpected rawAmount in ${serialized}`,
  );
  assert.equal(
    /"quota"\s*:/u.test(serialized),
    false,
    `Unexpected quota in ${serialized}`,
  );
  assert.equal(
    /"usedPercent"\s*:/u.test(serialized),
    false,
    `Unexpected usedPercent in ${serialized}`,
  );
}

void describe("star CLI commands, managed guard, diagnostics, and tracing", () => {
  void it(
    "exposes v7 contract discovery, unified structured/text output modes, usage vs domain error routing, and keeps internal jargon out of --help",
    { timeout: 120_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const version = await runSourceCliCommand({
          args: ["--version"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(version.exitCode, 0);
        assert.match(version.stdout, /^star /u);

        const rootHelp = await runSourceCliCommand({
          args: ["--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rootHelp.exitCode, 0);
        const helpLeakPattern =
          /(v3 envelope|v3 jsonl|local sse|process-group|nativepayload|sqlite|outbox|fake|star_test)/iu;
        assert.equal(helpLeakPattern.test(rootHelp.stdout), false);
        const subcommands = [
          "models",
          "create",
          "send",
          "invoke",
          "interrupt",
          "wait",
          "status",
          "list",
          "logs",
          "close",
          "gc",
          "quota",
          "ledger",
          "export",
          "doctor",
          "daemon",
          "setup",
        ] as const;
        for (const cmd of subcommands) {
          assert.ok(rootHelp.stdout.includes(cmd), `Missing ${cmd} in --help`);
          const subHelp = await runSourceCliCommand({
            args: [cmd, "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(subHelp.exitCode, 0);
          assert.equal(
            helpLeakPattern.test(subHelp.stdout),
            false,
            `Unexpected internal jargon in star ${cmd} --help:\n${subHelp.stdout}`,
          );
        }
        assert.ok(rootHelp.stdout.includes("kill"));

        const invokeHelp = await runSourceCliCommand({
          args: ["invoke", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invokeHelp.exitCode, 0);
        assert.equal(invokeHelp.stdout.toLowerCase().includes("fake"), false);

        const closeHelp = await runSourceCliCommand({
          args: ["close", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeHelp.exitCode, 0);
        assert.equal(closeHelp.stdout.includes("--force"), true);
        assert.equal(closeHelp.stdout.includes("--keep-worktree"), true);

        const rejectedUnknownFlag = await runSourceCliCommand({
          args: ["close", "ses_dummy", "--bogus-flag"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rejectedUnknownFlag.exitCode, 2);

        const rejectedSendModelOverride = await runSourceCliCommand({
          args: ["send", "ses_dummy", "-p", "hi", "--model", "other"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rejectedSendModelOverride.exitCode, 2);

        const rejectedWaitBothModes = await runSourceCliCommand({
          args: ["wait", "--all", "--any", "ses_dummy"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rejectedWaitBothModes.exitCode, 2);

        const schemaDir = await runSourceCliCommand({
          args: ["--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(schemaDir.exitCode, 0);
        const schemaDirDoc = JSON.parse(schemaDir.stdout) as {
          readonly kind: string;
          readonly schemaVersion: string;
        };
        assert.equal(schemaDirDoc.kind, "directory");
        assert.equal(schemaDirDoc.schemaVersion, "7");

        for (const badArgs of [
          ["models", "--output", "structured", "--output", "text"],
          ["models", "--json"],
          ["models", "--output=json"],
          ["models", "--schema=success:json"],
          ["models", "--output", "text", "--unknown-flag"],
        ]) {
          const rejectedUsage = await runSourceCliCommand({
            args: badArgs,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            rejectedUsage.exitCode,
            2,
            `Expected usageFailure exit 2 for ${JSON.stringify(badArgs)}`,
          );
          assert.equal(rejectedUsage.stdout, "");
          const usageDoc = JSON.parse(rejectedUsage.stderr) as {
            readonly schemaVersion: string;
            readonly kind: string;
          };
          assert.equal(usageDoc.schemaVersion, "3");
          assert.equal(usageDoc.kind, "usageFailure");
        }

        // Valid arguments hitting a business/domain error follow the selected outputMode (structured v3 vs text).
        const businessErrStructured = await runSourceCliCommand({
          args: ["status", "ses_missing_contract_err"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(businessErrStructured.exitCode, 1);
        assert.equal(businessErrStructured.stdout, "");
        const businessErrDoc = JSON.parse(businessErrStructured.stderr) as {
          readonly schemaVersion: string;
          readonly outputMode: string;
          readonly kind: string;
          readonly variant: string;
        };
        assert.equal(businessErrDoc.schemaVersion, "3");
        assert.equal(businessErrDoc.outputMode, "structured");
        assert.equal(businessErrDoc.kind, "failure");
        assert.equal(businessErrDoc.variant, "notFound");

        const businessErrText = await runSourceCliCommand({
          args: ["status", "ses_missing_contract_err", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(businessErrText.exitCode, 1);
        assert.equal(businessErrText.stdout, "");
        assert.throws(() => JSON.parse(businessErrText.stderr));
        assert.match(businessErrText.stderr, /ses_missing_contract_err/u);
      });
    },
  );

  void it(
    "completes full local workflow without Hub: models -> invoke -> status -> list -> logs -> close -> doctor",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              displayName: "shared-model",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
            {
              model: "globex/shared-model",
              provider: "globex",
              displayName: "shared-model",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "greet-acme",
              resultText: "Line 1 from acme\nLine 2 from acme",
              usage: {
                inputTokens: 10,
                outputTokens: 5,
                totalTokens: 15,
              },
            },
            {
              matchPrompt: "detached-globex",
              delayMs: 120,
              resultText: "Finished globex detached",
            },
            {
              matchPrompt: "fail-rate-limit",
              failTurn: {
                rpcCode: 429,
                message: "429 Too Many Requests",
                nativeContextRecoverable: false,
              },
            },
          ],
        });

        // 1. `star models` defaults to structured JSON (equivalent to --output structured), hides cost/quota, marks local_only.
        const modelsRes = await runSourceCliCommand({
          args: ["models"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(modelsRes.exitCode, 0);
        assert.equal(modelsRes.stderr, "");
        assertContainsNoCostOrQuota(modelsRes.stdout);
        const modelsEnv = parseStructuredData<{
          readonly archiveMode: string;
          readonly models: readonly {
            readonly harness: string;
            readonly model: string;
            readonly provider?: string;
          }[];
        }>(modelsRes.stdout);
        assert.equal(modelsEnv.schemaVersion, "3");
        assert.equal(modelsEnv.outputMode, "structured");
        assert.equal(modelsEnv.data.archiveMode, "local_only");
        const fakeModels = modelsEnv.data.models.filter(
          (m) => m.harness === "mcode",
        );
        assert.equal(fakeModels.length, 2);
        assert.deepStrictEqual(
          fakeModels.map((m) => m.model),
          ["acme/shared-model", "globex/shared-model"],
        );

        const modelsExplicitStructured = await runSourceCliCommand({
          args: ["models", "--no-refresh", "--output", "structured"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(modelsExplicitStructured.exitCode, 0);
        assert.equal(modelsExplicitStructured.stderr, "");
        const modelsExplicitEnv = parseStructuredData<{
          readonly archiveMode: string;
          readonly models: readonly {
            readonly harness: string;
            readonly model: string;
            readonly provider?: string;
          }[];
        }>(modelsExplicitStructured.stdout);
        assert.equal(modelsExplicitEnv.schemaVersion, "3");
        assert.equal(modelsExplicitEnv.outputMode, "structured");
        assert.deepStrictEqual(
          modelsExplicitEnv.data.models,
          modelsEnv.data.models,
        );
        assert.equal(
          modelsExplicitEnv.data.archiveMode,
          modelsEnv.data.archiveMode,
        );

        const defaultList = await runSourceCliCommand({
          args: ["list"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const explicitList = await runSourceCliCommand({
          args: ["list", "--output=structured"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(defaultList.exitCode, 0);
        assert.equal(explicitList.exitCode, 0);
        assert.deepStrictEqual(
          JSON.parse(defaultList.stdout),
          JSON.parse(explicitList.stdout),
        );

        const modelsText = await runSourceCliCommand({
          args: ["models", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(modelsText.exitCode, 0);
        assert.ok(modelsText.stdout.includes("local-only"));
        assert.ok(modelsText.stdout.includes("acme/shared-model"));
        assert.ok(modelsText.stdout.includes("globex/shared-model"));

        // 2. Subsequent CLI call with mutated PATH still uses daemon's own process env.
        const mutatedEnv = { ...envCtx.env, PATH: "/nonexistent" };
        const inv1 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--effort",
            "high",
            "--workspace",
            "inherit",
            "-p",
            "greet-acme",
          ],
          cwd: envCtx.repoDir,
          env: mutatedEnv,
        });
        assert.equal(inv1.exitCode, 0, inv1.stderr);
        assertContainsNoCostOrQuota(inv1.stdout);
        const inv1Data = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
          readonly effortSelection: string;
          readonly resultText?: string;
          readonly archiveMode: string;
        }>(inv1.stdout);
        assert.equal(inv1Data.data.status, "completed");
        assert.equal(inv1Data.data.effortSelection, "explicit");
        assert.equal(inv1Data.data.archiveMode, "local_only");
        assert.equal(
          inv1Data.data.resultText,
          "Line 1 from acme\nLine 2 from acme",
        );

        // 3. Explicit unsupported effort fails without falling back or downgrading.
        const badEffort = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "globex/shared-model",
            "--effort",
            "high",
            "--workspace",
            "inherit",
            "-p",
            "should-not-run",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badEffort.exitCode, 1);

        // 4. Harness failure is reported directly without auto-retry or target switch.
        const rateLimitFail = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "fail-rate-limit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rateLimitFail.exitCode, 1);
        const failedBody = JSON.parse(rateLimitFail.stderr) as {
          readonly kind: string;
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly status: string;
          };
        };
        assert.equal(failedBody.data.status, "failed");

        // 5. --detach returns immediately with sessionId & turnId and reuses worker pool (hits >= 1).
        const detached = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "globex/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "detached-globex",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(detached.exitCode, 0);
        const detachedData = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly effortSelection: string;
        }>(detached.stdout).data;
        assert.equal(detachedData.effortSelection, "harness_default");

        // Poll via `star status <turnId>` until completed.
        let settledStatus = "running";
        for (let i = 0; i < 40; i += 1) {
          const st = await runSourceCliCommand({
            args: ["status", detachedData.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(st.exitCode, 0);
          assertContainsNoCostOrQuota(st.stdout);
          const stPayload = parseStructuredData<{
            readonly turn: {
              readonly status: string;
              readonly resultText?: string;
            };
          }>(st.stdout).data;
          settledStatus = stPayload.turn.status;
          if (settledStatus === "completed") {
            assert.equal(stPayload.turn.resultText, "Finished globex detached");
            break;
          }
          await new Promise((r) => setTimeout(r, 30));
        }
        assert.equal(settledStatus, "completed");

        // 6. `star list` scopes to current main repository by default; verify from another repo dir.
        const otherRepo = path.join(envCtx.rootDir, "other-repo");
        mkdirSync(otherRepo, { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: otherRepo });
        const listOtherRepo = await runSourceCliCommand({
          args: ["list"],
          cwd: otherRepo,
          env: envCtx.env,
        });
        assert.equal(listOtherRepo.exitCode, 0);
        assert.equal(
          parseStructuredData<{ readonly items: readonly unknown[] }>(
            listOtherRepo.stdout,
          ).data.items.length,
          0,
        );

        const listAllRepos = await runSourceCliCommand({
          args: ["list", "--all-repos"],
          cwd: otherRepo,
          env: envCtx.env,
        });
        assert.equal(listAllRepos.exitCode, 0);
        assert.equal(
          parseStructuredData<{ readonly items: readonly unknown[] }>(
            listAllRepos.stdout,
          ).data.items.length,
          3,
        );

        // 7. `star logs --tail` reads milestone summaries without cost/quota.
        const logsRes = await runSourceCliCommand({
          args: ["logs", inv1Data.data.sessionId, "--tail", "2"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsRes.exitCode, 0);
        const logLines = logsRes.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly kind: string;
                readonly data: { readonly sequence: number };
              },
          );
        const records = logLines.filter((l) => l.kind === "record");
        assert.equal(records.length, 2);
        assert.ok(records[0]!.data.sequence < records[1]!.data.sequence);

        // 8. Check `star doctor` shows distinct exclusive workers and hits >= 1 after same-session follow-up.
        const followUp1 = await runSourceCliCommand({
          args: ["send", inv1Data.data.sessionId, "-p", "followup-acme"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(followUp1.exitCode, 0, followUp1.stderr);
        const docBeforeClose = await runSourceCliCommand({
          args: ["doctor"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(docBeforeClose.exitCode, 0);
        const docBefore = parseStructuredData<{
          readonly diagnostics: {
            readonly workerPool: {
              readonly hits: number;
              readonly misses: number;
              readonly managedProcesses: readonly { readonly pid: number }[];
            };
          };
        }>(docBeforeClose.stdout).data;
        assert.ok(docBefore.diagnostics.workerPool.hits >= 1);
        assert.equal(
          docBefore.diagnostics.workerPool.managedProcesses.length,
          3,
        );

        // 9. `star close` marks closed, keeps turn/ledger readable via `status <turnId>` and `ledger`, and cleans up workers.
        for (const sid of [
          inv1Data.data.sessionId,
          failedBody.data.sessionId,
          detachedData.sessionId,
        ]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closed.exitCode, 0, closed.stderr);
        }

        // After close, list default returns 0 active sessions, while --all includes closed.
        const activeList = await runSourceCliCommand({
          args: ["list"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(
          parseStructuredData<{ readonly items: readonly unknown[] }>(
            activeList.stdout,
          ).data.items.length,
          0,
        );
        const allList = await runSourceCliCommand({
          args: ["list", "--all"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(
          parseStructuredData<{ readonly items: readonly unknown[] }>(
            allList.stdout,
          ).data.items.length,
          3,
        );

        // Turn status and usage ledger remain preserved after close.
        const closedStatusByTurn = await runSourceCliCommand({
          args: ["status", inv1Data.data.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closedStatusByTurn.exitCode, 0);
        const closedTurnData = parseStructuredData<{
          readonly session: { readonly summaryStatus: string };
          readonly turn: {
            readonly status: string;
            readonly resultText?: string;
          };
        }>(closedStatusByTurn.stdout).data;
        assert.equal(closedTurnData.session.summaryStatus, "closed");
        assert.equal(closedTurnData.turn.status, "completed");

        const daemonClient = await envCtx.getDaemonClient();
        const ledgerRes = await daemonClient.v1.sessions[
          ":sessionId"
        ].ledger.$get({
          param: { sessionId: inv1Data.data.sessionId },
          query: {},
        });
        assert.equal(ledgerRes.status, 200);
        const ledger = await ledgerRes.json();
        assert.equal(ledger.items.length, 1);
        assert.equal(ledger.items[0]?.harnessVersion, "0.8.8");
        assert.equal(ledger.items[0]?.tokens?.inputTokens, 10);
      });
    },
  );

  void it(
    "allows star tickets while rejecting unauthorized session controls, node setup, daemon controls, and top-level discovery flags under STAR_MANAGED without side effects",
    { timeout: 60_000 },
    async (t) => {
      const closedPortServer = http.createServer();
      await new Promise<void>((resolve) =>
        closedPortServer.listen(0, "127.0.0.1", () => resolve()),
      );
      const addr = closedPortServer.address();
      assert.ok(addr !== null && typeof addr !== "string");
      const dummyHubUrl = `http://127.0.0.1:${String(addr.port)}`;
      await new Promise<void>((resolve) =>
        closedPortServer.close(() => resolve()),
      );

      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_HUB_INGEST_URL: dummyHubUrl,
            STAR_HUB_INGEST_TOKEN: "secret-ingest-token",
            STAR_HUB_READ_URL: dummyHubUrl,
            STAR_HUB_READ_TOKEN: "secret-read-token",
          },
        },
        async (envCtx) => {
          const envDumpPath = path.join(envCtx.rootDir, "managed-env.json");
          envCtx.writeFakeConfig({
            harnessVersion: "0.8.8",
            authenticated: true,
            recordEnvPath: envDumpPath,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["low"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "outer-baseline",
                resultText: "outer ok",
              },
            ],
          });

          // 1. Outer caller runs a normal session and probes harness; verify harness child env.
          const outerInvoke = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "outer-baseline",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(outerInvoke.exitCode, 0, outerInvoke.stderr);
          const sessionId = parseStructuredData<{
            readonly sessionId: string;
          }>(outerInvoke.stdout).data.sessionId;

          const childEnv = JSON.parse(
            readFileSync(envDumpPath, "utf8"),
          ) as Record<string, string | undefined>;
          assert.equal(childEnv.STAR_MANAGED, "1");
          assert.equal(childEnv.STAR_HUB_INGEST_URL, undefined);
          assert.equal(childEnv.STAR_HUB_INGEST_TOKEN, undefined);
          assert.equal(childEnv.STAR_HUB_READ_URL, undefined);
          assert.equal(childEnv.STAR_HUB_READ_TOKEN, undefined);

          // 2. Managed caller using a completely untouched stateDir/socketPath must fail with zero filesystem or process side effects.
          const freshRoot = mkdtempSync(
            path.join(tmpdir(), "star-managed-zero-"),
          );
          try {
            const untouchedStateDir = path.join(freshRoot, "state");
            const untouchedSockDir = mkdtempSync(path.join(tmpdir(), "smz-"));
            const untouchedSocket = path.join(untouchedSockDir, "d.sock");
            try {
              const managedFreshEnv = {
                ...envCtx.env,
                STAR_MANAGED: "1",
                STAR_STATE_DIR: untouchedStateDir,
                STAR_SOCKET_PATH: untouchedSocket,
              };

              const blockedInvocations: readonly (readonly string[])[] = [
                [],
                ["--unknown-flag"],
                ["--help"],
                ["-h"],
                ["--version"],
                ["-V"],
                ["--schema"],
                ["models"],
                ["list"],
                ["list", "--all"],
                ["status", sessionId],
                ["doctor"],
                ["quota"],
                [
                  "create",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                ],
                [
                  "invoke",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                  "-p",
                  "nested",
                ],
                ["send", sessionId, "-p", "nested"],
                ["wait", sessionId],
                ["interrupt", sessionId],
                ["close", sessionId],
                ["kill", sessionId],
                ["turns", sessionId],
                ["logs", sessionId],
                ["tools", sessionId],
                ["transcript", sessionId],
                ["ledger", sessionId],
                [
                  "export",
                  "--session",
                  sessionId,
                  "--out",
                  path.join(freshRoot, "never-export"),
                ],
                ["setup", "--help"],
                ["setup", "--no-hub"],
                ["daemon", "status"],
                ["daemon", "stop"],
                ["-p", "tickets"],
                ["--", "tickets", "list"],
                ["--output", "text", "tickets", "list"],
              ];

              for (const args of blockedInvocations) {
                const res = await runSourceCliCommand({
                  args,
                  cwd: envCtx.repoDir,
                  env: managedFreshEnv,
                });
                assert.equal(
                  res.exitCode,
                  1,
                  `Expected exitCode=1 for managed args=${JSON.stringify(args)}, got ${String(res.exitCode)} stdout=${res.stdout}`,
                );
                assert.equal(res.stdout, "");
                const errBody = JSON.parse(res.stderr) as {
                  readonly schemaVersion: string;
                  readonly kind: string;
                  readonly variant: string;
                  readonly data: { readonly code: string };
                };
                assert.equal(errBody.schemaVersion, "3");
                assert.equal(errBody.kind, "failure");
                assert.equal(errBody.variant, "managedForbidden");
                assert.equal(errBody.data.code, "MANAGED_RECURSION_FORBIDDEN");
              }

              // Text mode & lowercase "true" still reject with fixed structured v3 managedForbidden before option parsing.
              for (const textArgs of [
                ["status", sessionId, "--output", "text"],
                ["--help", "--output", "text"],
              ]) {
                const textRes = await runSourceCliCommand({
                  args: textArgs,
                  cwd: envCtx.repoDir,
                  env: {
                    ...managedFreshEnv,
                    STAR_MANAGED: "true",
                  },
                });
                assert.equal(textRes.exitCode, 1);
                assert.equal(textRes.stdout, "");
                const textErrBody = JSON.parse(textRes.stderr) as {
                  readonly schemaVersion: string;
                  readonly outputMode: string;
                  readonly kind: string;
                  readonly variant: string;
                  readonly data: { readonly code: string };
                };
                assert.equal(textErrBody.schemaVersion, "3");
                assert.equal(textErrBody.outputMode, "structured");
                assert.equal(textErrBody.kind, "failure");
                assert.equal(textErrBody.variant, "managedForbidden");
                assert.equal(
                  textErrBody.data.code,
                  "MANAGED_RECURSION_FORBIDDEN",
                );
              }

              // Also reject reading the existing outer session on the active daemon's stateDir.
              const managedActiveRes = await runSourceCliCommand({
                args: ["status", sessionId],
                cwd: envCtx.repoDir,
                env: { ...envCtx.env, STAR_MANAGED: "1" },
              });
              assert.equal(managedActiveRes.exitCode, 1);
              assert.equal(
                (
                  JSON.parse(managedActiveRes.stderr) as {
                    readonly data: { readonly code: string };
                  }
                ).data.code,
                "MANAGED_RECURSION_FORBIDDEN",
              );

              assert.equal(existsSync(untouchedStateDir), false);
              assert.equal(existsSync(untouchedSocket), false);

              // Managed caller without nested dispatch may still run `star tickets` discovery and local CRUD without touching daemon state/socket.
              const managedTicketsHelp = await runSourceCliCommand({
                args: ["tickets", "--help"],
                cwd: envCtx.repoDir,
                env: managedFreshEnv,
              });
              assert.equal(
                managedTicketsHelp.exitCode,
                0,
                managedTicketsHelp.stderr,
              );
              assert.match(managedTicketsHelp.stdout, /init/u);

              const managedTicketsSchema = await runSourceCliCommand({
                args: ["tickets", "--schema"],
                cwd: envCtx.repoDir,
                env: managedFreshEnv,
              });
              assert.equal(
                managedTicketsSchema.exitCode,
                0,
                managedTicketsSchema.stderr,
              );

              const managedTicketProjectDir = path.join(
                freshRoot,
                "managed-tickets-project",
              );
              mkdirSync(managedTicketProjectDir, { recursive: true });
              const managedTicketStateDir = path.join(
                freshRoot,
                "managed-tickets-state",
              );
              const managedTicketsEnv = {
                ...managedFreshEnv,
                STAR_STATE_DIR: managedTicketStateDir,
              };
              delete (managedTicketsEnv as Record<string, string | undefined>)
                .STAR_HUB_INGEST_URL;
              delete (managedTicketsEnv as Record<string, string | undefined>)
                .STAR_HUB_INGEST_TOKEN;
              delete (managedTicketsEnv as Record<string, string | undefined>)
                .STAR_HUB_READ_URL;
              delete (managedTicketsEnv as Record<string, string | undefined>)
                .STAR_HUB_READ_TOKEN;
              const initRes = await runSourceCliCommand({
                args: [
                  "tickets",
                  "init",
                  "--tickets-dir",
                  "issues",
                  "--completed-status",
                  "resolved",
                ],
                cwd: managedTicketProjectDir,
                env: managedTicketsEnv,
              });
              assert.equal(initRes.exitCode, 0, initRes.stderr);

              const managedIssuesDir = path.join(
                managedTicketProjectDir,
                "issues",
              );
              mkdirSync(managedIssuesDir, { recursive: true });
              writeFileSync(
                path.join(managedIssuesDir, "06.md"),
                '---\nid: "06"\nstatus: "open"\nblocked_by: []\n---\n\n# Managed Ticket\n',
                "utf8",
              );

              const listTicketRes = await runSourceCliCommand({
                args: ["tickets", "list"],
                cwd: managedTicketProjectDir,
                env: managedTicketsEnv,
              });
              assert.equal(listTicketRes.exitCode, 0, listTicketRes.stderr);
              assert.equal(
                parseStructuredData<{
                  readonly items: readonly {
                    readonly id: string;
                    readonly status: string;
                    readonly filePath: string;
                  }[];
                }>(listTicketRes.stdout).data.items[0]?.status,
                "open",
              );

              const updateTicketRes = await runSourceCliCommand({
                args: ["tickets", "status", "06", "--status", "resolved"],
                cwd: managedTicketProjectDir,
                env: managedTicketsEnv,
              });
              assert.equal(updateTicketRes.exitCode, 0, updateTicketRes.stderr);

              const syncTicketRes = await runSourceCliCommand({
                args: ["tickets", "sync"],
                cwd: managedTicketProjectDir,
                env: managedTicketsEnv,
              });
              assert.equal(syncTicketRes.exitCode, 0, syncTicketRes.stderr);

              const historyRes = await runSourceCliCommand({
                args: ["tickets", "history", "--ticket", "06"],
                cwd: managedTicketProjectDir,
                env: managedTicketsEnv,
              });
              assert.equal(historyRes.exitCode, 0, historyRes.stderr);
              assert.equal(
                parseStructuredData<{ readonly items: readonly unknown[] }>(
                  historyRes.stdout,
                ).data.items.length,
                2,
              );

              assert.equal(existsSync(untouchedStateDir), false);
              assert.equal(existsSync(untouchedSocket), false);
              assert.equal(
                existsSync(path.join(managedTicketStateDir, "star.sqlite")),
                false,
              );
              assert.equal(
                existsSync(path.join(managedTicketStateDir, "config.json")),
                false,
              );
            } finally {
              rmSync(untouchedSockDir, { recursive: true, force: true });
            }
          } finally {
            rmSync(freshRoot, { recursive: true, force: true });
          }

          // 3. Outer caller still sees untouched session and closes it cleanly.
          const listAfter = await runSourceCliCommand({
            args: ["list", "--all"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(listAfter.exitCode, 0);
          const listItems = parseStructuredData<{
            readonly items: readonly {
              readonly sessionId: string;
              readonly turnCount: number;
            }[];
          }>(listAfter.stdout).data.items;
          assert.equal(listItems.length, 1);
          assert.equal(listItems[0]?.sessionId, sessionId);
          assert.equal(listItems[0]?.turnCount, 1);

          const closeOuter = await runSourceCliCommand({
            args: ["close", sessionId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closeOuter.exitCode, 0);
        },
      );
    },
  );

  void it(
    "interrupts only the targeted foreground turn on AbortSignal",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "hang-foreground",
              hangUntilInterrupt: true,
              interruptDelayMs: 30,
            },
          ],
        });

        const controller = new AbortController();
        const resPromise = runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "hang-foreground",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          signal: controller.signal,
        });
        await waitForActiveWaiterTurnId(envCtx);
        controller.abort("SIGINT");
        const res = await resPromise;
        assert.equal(res.exitCode, 1);
        const failure = JSON.parse(res.stderr) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly status: string;
          };
        };
        assert.equal(failure.data.status, "interrupted");

        const closeRes = await runSourceCliCommand({
          args: ["close", failure.data.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeRes.exitCode, 0);
      });
    },
  );

  void it(
    "distinguishes not_found, spawn_failed, and auth_failed in doctor diagnostics",
    { timeout: 60_000 },
    async (t) => {
      const emptyBin = "/tmp/star-empty-bin-nonexistent";
      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            PATH: emptyBin,
          },
        },
        async (envCtx) => {
          const notFoundDoc = await runSourceCliCommand({
            args: ["doctor"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(notFoundDoc.exitCode, 0);
          const harnesses = parseStructuredData<{
            readonly diagnostics: {
              readonly harnesses: readonly {
                readonly harness: string;
                readonly status: string;
              }[];
            };
          }>(notFoundDoc.stdout).data.diagnostics.harnesses;
          assert.equal(
            harnesses.find((h) => h.harness === "codex")?.status,
            "not_found",
          );
          assert.equal(
            harnesses.find((h) => h.harness === "mcode")?.status,
            "not_found",
          );
        },
      );

      // spawn_failed via crashing codex binary on PATH and crashing ACP startup
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const badBinDir = path.join(envCtx.rootDir, "bad-bin");
        mkdirSync(badBinDir, { recursive: true });
        const badCodex = path.join(badBinDir, "codex");
        writeFileSync(badCodex, "#!/bin/sh\nexit 127\n", "utf8");
        chmodSync(badCodex, 0o755);

        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          versionExitCode: 2,
          versionStderr: "binary crashed",
        });

        await envCtx.stopDaemonGracefully();
        const customEnv = {
          ...envCtx.env,
          PATH: `${badBinDir}:${envCtx.env.PATH ?? ""}`,
        };
        const spawnFailDoc = await runSourceCliCommand({
          args: ["doctor"],
          cwd: envCtx.repoDir,
          env: customEnv,
        });
        assert.equal(spawnFailDoc.exitCode, 0);
        const harnesses = parseStructuredData<{
          readonly diagnostics: {
            readonly harnesses: readonly {
              readonly harness: string;
              readonly status: string;
            }[];
          };
        }>(spawnFailDoc.stdout).data.diagnostics.harnesses;
        assert.equal(
          harnesses.find((h) => h.harness === "codex")?.status,
          "spawn_failed",
        );
        assert.equal(
          harnesses.find((h) => h.harness === "mcode")?.status,
          "spawn_failed",
        );

        // auth_failed when ACP harness reports authentication error over protocol.
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: false,
        });
        const authFailDoc = await runSourceCliCommand({
          args: ["doctor", "--refresh"],
          cwd: envCtx.repoDir,
          env: customEnv,
        });
        assert.equal(authFailDoc.exitCode, 0);
        const authHarnesses = parseStructuredData<{
          readonly diagnostics: {
            readonly harnesses: readonly {
              readonly harness: string;
              readonly status: string;
            }[];
          };
        }>(authFailDoc.stdout).data.diagnostics.harnesses;
        assert.equal(
          authHarnesses.find((h) => h.harness === "mcode")?.status,
          "auth_failed",
        );
      });
    },
  );

  void it(
    "supports toggling detailed tracing off and on with comparable results and bounded overhead",
    { timeout: 60_000 },
    async (t) => {
      const runWithTrace = async (traceVal: "0" | "1") => {
        let elapsedMs = 0;
        let traceCount = 0;
        let tracingFlag = false;
        let resultText: string | undefined;

        await withIsolatedTestEnv(
          t,
          { extraEnv: { STAR_TRACE: traceVal } },
          async (envCtx) => {
            const started = performance.now();
            const res = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "inherit",
                "-p",
                "trace-check",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(res.exitCode, 0);
            const payload = parseStructuredData<{
              readonly sessionId: string;
              readonly resultText?: string;
            }>(res.stdout).data;
            resultText = payload.resultText;

            const doc = await runSourceCliCommand({
              args: ["doctor"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(doc.exitCode, 0);
            const diag = parseStructuredData<{
              readonly diagnostics: {
                readonly tracingEnabled: boolean;
                readonly traceEventCount?: number;
              };
            }>(doc.stdout).data.diagnostics;
            tracingFlag = diag.tracingEnabled;
            traceCount = diag.traceEventCount ?? 0;

            const closed = await runSourceCliCommand({
              args: ["close", payload.sessionId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(closed.exitCode, 0);
            elapsedMs = performance.now() - started;
          },
        );
        return { elapsedMs, traceCount, tracingFlag, resultText };
      };

      const off = await runWithTrace("0");
      const on = await runWithTrace("1");

      assert.equal(off.tracingFlag, false);
      assert.equal(off.traceCount, 0);
      assert.equal(on.tracingFlag, true);
      assert.ok(on.traceCount > 0);
      assert.equal(off.resultText, on.resultText);
      assert.ok(on.elapsedMs < 15_000 && off.elapsedMs < 15_000);
    },
  );

  void it(
    "handles broken stdout pipe cleanly on logs --follow without cancelling turn and enforces disk capacity gate",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const pipeFollowGate = path.join(envCtx.rootDir, "pipe-follow.gate");
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "pipe-follow-slow",
              waitForFileBeforeTurnComplete: pipeFollowGate,
              resultText: "Completed after pipe closed",
            },
          ],
        });

        const det = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "pipe-follow-slow",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(det.exitCode, 0);
        const { sessionId, turnId } = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(det.stdout).data;

        // Spawn `logs <id> --follow`, destroy stdout after receiving initial lines,
        // and only then release the turn gate so the completion milestone hits EPIPE.
        let gateReleased = false;
        const releaseGate = () => {
          if (!gateReleased) {
            gateReleased = true;
            writeFileSync(pipeFollowGate, "go\n", "utf8");
          }
        };
        let exitCode: number;
        try {
          exitCode = await new Promise<number>((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [
                "--disable-warning=ExperimentalWarning",
                "--conditions=source",
                path.join(packageRoot, "src", "cli.ts"),
                "logs",
                sessionId,
                "--follow",
              ],
              {
                cwd: envCtx.repoDir,
                env: envCtx.env,
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            let outputBuf = "";
            let destroyed = false;
            child.stdout.setEncoding("utf8");
            child.stdout.once("close", releaseGate);
            child.stdout.on("data", (chunk: string) => {
              outputBuf += chunk;
              const lines = outputBuf.split("\n").filter(Boolean);
              if (!destroyed && lines.length >= 2) {
                destroyed = true;
                child.stdout.destroy();
              }
            });
            child.once("error", reject);
            child.once("close", (code) => resolve(code ?? 1));
          });
        } finally {
          releaseGate();
        }
        assert.equal(exitCode, 0);

        let diag = await envCtx.readDiagnostics();
        const subDeadline = Date.now() + 2_000;
        while (diag?.activeLogSubscribers !== 0 && Date.now() < subDeadline) {
          await new Promise((r) => setTimeout(r, 40));
          diag = await envCtx.readDiagnostics();
        }
        assert.equal(diag?.activeLogSubscribers, 0);

        // Wait until turn finishes and close session.
        for (let i = 0; i < 40; i += 1) {
          const st = await runSourceCliCommand({
            args: ["status", turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          const status = parseStructuredData<{
            readonly turn: {
              readonly status: string;
              readonly resultText?: string;
            };
          }>(st.stdout).data.turn.status;
          if (status === "completed") break;
          await new Promise((r) => setTimeout(r, 30));
        }
        const finalSt = await runSourceCliCommand({
          args: ["status", turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(
          parseStructuredData<{
            readonly turn: {
              readonly status: string;
              readonly resultText?: string;
            };
          }>(finalSt.stdout).data.turn.resultText,
          "Completed after pipe closed",
        );

        const closed = await runSourceCliCommand({
          args: ["close", sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closed.exitCode, 0);
      });

      // Disk capacity check: reject new invoke with insufficient storage while preserving diagnostics/list/close.
      await withIsolatedTestEnv(
        t,
        {
          extraEnv: {
            STAR_MIN_FREE_DISK_BYTES: String(Number.MAX_SAFE_INTEGER),
          },
        },
        async (envCtx) => {
          const rejected = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "blocked-by-disk",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(rejected.exitCode, 1);
          const err = JSON.parse(rejected.stderr) as {
            readonly data: { readonly code: string };
          };
          assert.equal(err.data.code, "CAPACITY_EXCEEDED");

          const doc = await runSourceCliCommand({
            args: ["doctor"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(doc.exitCode, 0);
          assert.equal(
            parseStructuredData<{
              readonly diagnostics: {
                readonly storage: { readonly capacityBlocked: boolean };
              };
            }>(doc.stdout).data.diagnostics.storage.capacityBlocked,
            true,
          );
        },
      );
    },
  );

  void it(
    "continues polling foreground wait and post-interrupt wait across multiple wait windows without treating running/stopping as settled",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "multi-window-long-turn",
              delayMs: 260,
              resultText: "Completed across multiple wait windows",
            },
            {
              matchPrompt: "multi-window-slow-interrupt",
              hangUntilInterrupt: true,
              interruptDelayMs: 180,
            },
            {
              matchPrompt: "multi-window-second-signal",
              hangUntilInterrupt: true,
              interruptDelayMs: 350,
            },
          ],
        });

        // 1. Long turn exceeds single wait window (50ms) and spans multiple poll cycles -> must succeed.
        const longRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "multi-window-long-turn",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          waitTimeoutMs: 50,
        });
        assert.equal(longRes.exitCode, 0, longRes.stderr);
        const longData = parseStructuredData<{
          readonly sessionId: string;
          readonly status: string;
          readonly resultText?: string;
        }>(longRes.stdout).data;
        assert.equal(longData.status, "completed");
        assert.equal(
          longData.resultText,
          "Completed across multiple wait windows",
        );

        // 2. Post-interrupt wait also spans multiple wait windows while status is `stopping` -> waits for `interrupted`.
        const abortCtrl = new AbortController();
        const intPromise = runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "multi-window-slow-interrupt",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          signal: abortCtrl.signal,
          waitTimeoutMs: 50,
        });
        await waitForActiveWaiterTurnId(envCtx);
        abortCtrl.abort("SIGINT");
        const intRes = await intPromise;
        assert.equal(intRes.exitCode, 1);
        const intData = JSON.parse(intRes.stderr) as {
          readonly data: {
            readonly sessionId: string;
            readonly status: string;
          };
        };
        assert.equal(intData.data.status, "interrupted");

        for (const sid of [longData.sessionId, intData.data.sessionId]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closed.exitCode, 0, closed.stderr);
        }

        // 3. Second cancel signal (`settleSignal`) exits post-interrupt wait cleanly while turn is `stopping`.
        const firstSig = new AbortController();
        const secondSig = new AbortController();
        const daemonClient = await envCtx.getDaemonClient();
        const secondPromise = runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "multi-window-second-signal",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          signal: firstSig.signal,
          settleSignal: secondSig.signal,
          waitTimeoutMs: 40,
        });
        const slowTurnId = await waitForActiveWaiterTurnId(envCtx);
        firstSig.abort("SIGINT");
        const stopDeadline = Date.now() + 5000;
        while (Date.now() < stopDeadline) {
          const stRes = await daemonClient.v1.turns[":turnId"].status.$get({
            param: { turnId: slowTurnId },
          });
          if (
            stRes.status === 200 &&
            (await stRes.json()).turn.status === "stopping"
          ) {
            break;
          }
          await new Promise((r) => setTimeout(r, 15));
        }
        secondSig.abort("SIGINT");
        const secondRes = await secondPromise;
        assert.equal(secondRes.exitCode, 1);
        const secondErr = JSON.parse(secondRes.stderr) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
            readonly status: string;
          };
        };
        assert.equal(secondErr.data.status, "stopping");

        // Wait for background turn to finish interrupting, then close cleanly.
        const waited = await daemonClient.v1.turns.wait.$post({
          json: {
            targets: [secondErr.data.turnId],
            mode: "all",
            timeoutMs: 5000,
          },
        });
        assert.equal(waited.status, 200);
        assert.equal((await waited.json()).turns[0]?.status, "interrupted");

        const closedSecond = await runSourceCliCommand({
          args: ["close", secondErr.data.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closedSecond.exitCode, 0, closedSecond.stderr);
      });
    },
  );

  void it("supports star quota, non-blocking slow quota refresh, enhanced doctor/status, and send freeze for pre-existing local_only sessions", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        installAgy: true,
        fakeConfig: {
          harnessVersion: "0.8.8",
          authenticated: true,
          quotaDelayMs: 3500,
          quotaWindows: [
            {
              scope: "pool",
              pool: "gemini",
              windowKey: "5h",
              remainingPercent: 0,
              resetsAt: "2026-12-14T00:00:00.000Z",
            },
            {
              scope: "unknown",
              windowKey: "daily",
              remainingPercent: 45,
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
              matchPrompt: "trigger-429-quota",
              failTurn: { rpcCode: 429, message: "429 acme rate limit" },
            },
            { matchPrompt: "ok", resultText: "dispatched-even-with-429" },
          ],
        },
      },
      async (envCtx) => {
        // 1. Start daemon first so cold boot doesn't skew latency, then run slow quota refresh concurrently with `create`.
        const daemonStart = await runSourceCliCommand({
          args: ["daemon", "start"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(daemonStart.exitCode, 0, daemonStart.stderr);

        const quotaStart = Date.now();
        const quotaRefreshPromise = runSourceCliCommand({
          args: ["quota", "--refresh"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        const createStart = Date.now();
        const created = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const createElapsedMs = Date.now() - createStart;
        assert.equal(created.exitCode, 0, created.stderr);
        assert.ok(
          createElapsedMs < 2500,
          `create unexpectedly waited on quota probe (${String(createElapsedMs)}ms)`,
        );
        const createdSid = parseStructuredData<{ readonly sessionId: string }>(
          created.stdout,
        ).data.sessionId;

        // 2. Await the concurrent quota refresh, trigger a 429 rate-limit snapshot on mcode, and inspect JSON/text outputs.
        const quotaRefreshRes = await quotaRefreshPromise;
        const quotaElapsedMs = Date.now() - quotaStart;
        assert.equal(quotaRefreshRes.exitCode, 0, quotaRefreshRes.stderr);
        assert.ok(
          quotaElapsedMs >= 3000,
          `expected slow quota refresh duration >= 3000ms, got ${String(quotaElapsedMs)}ms`,
        );

        const rateLimitRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "trigger-429-quota",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rateLimitRes.exitCode, 1);
        const rateLimitSid = (
          JSON.parse(rateLimitRes.stderr) as {
            readonly data: { readonly sessionId: string };
          }
        ).data.sessionId;
        await runSourceCliCommand({
          args: ["close", rateLimitSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });

        const quotaJsonRes = await runSourceCliCommand({
          args: ["quota"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(quotaJsonRes.exitCode, 0, quotaJsonRes.stderr);
        const quotaPayload = parseStructuredData<{
          readonly nodeId: string;
          readonly snapshots: readonly {
            readonly harness: string;
            readonly authError?: string;
            readonly rateLimitError?: string;
            readonly windows: readonly {
              readonly scope: string;
              readonly provider?: string;
              readonly pool?: string;
              readonly windowKey: string;
              readonly limited?: boolean;
            }[];
          }[];
        }>(quotaJsonRes.stdout);
        const agySnap = quotaPayload.data.snapshots.find(
          (s) => s.harness === "agy",
        );
        assert.ok(agySnap !== undefined, "expected agy harness quota snapshot");
        assert.equal(agySnap.windows.length, 2);
        assert.equal(agySnap.windows[0]?.pool, "gemini");
        assert.equal(agySnap.windows[0]?.limited, true);
        assert.equal(agySnap.windows[1]?.provider, undefined);
        assert.equal(agySnap.windows[1]?.pool, undefined);

        const mcodeSnap = quotaPayload.data.snapshots.find(
          (s) => s.harness === "mcode",
        );
        assert.equal(mcodeSnap?.rateLimitError, "429 acme rate limit");

        const quotaTextRes = await runSourceCliCommand({
          args: ["quota", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(quotaTextRes.exitCode, 0, quotaTextRes.stderr);
        assert.ok(quotaTextRes.stdout.includes("429 acme rate limit"));
        assert.ok(quotaTextRes.stdout.includes("gemini"));

        // 3. Shut down daemon and restart with an invalid STAR_HUB_INGEST_URL.
        // Pre-existing local_only session first `send` must STILL succeed (archive freeze fix)
        // AND never block due to exhausted/429 quota snapshots.
        await envCtx.stopDaemonGracefully();
        const badHubEnv = {
          ...envCtx.env,
          STAR_HUB_INGEST_URL: "not-a-valid-hub-url",
        };
        const sendRes = await runSourceCliCommand({
          args: ["send", createdSid, "-p", "ok"],
          cwd: envCtx.repoDir,
          env: badHubEnv,
        });
        assert.equal(sendRes.exitCode, 0, sendRes.stderr);
        assert.equal(
          parseStructuredData<{ readonly resultText?: string }>(sendRes.stdout)
            .data.resultText,
          "dispatched-even-with-429",
        );

        // 4. Verify status (JSON & text) reports local_only archiveSync cleanly.
        const statusJson = await runSourceCliCommand({
          args: ["status", createdSid],
          cwd: envCtx.repoDir,
          env: badHubEnv,
        });
        assert.equal(statusJson.exitCode, 0, statusJson.stderr);
        const statusData = parseStructuredData<{
          readonly archiveSync?: {
            readonly state: string;
            readonly archiveMode: string;
            readonly pendingCount: number;
          };
        }>(statusJson.stdout).data;
        assert.equal(statusData.archiveSync?.state, "local_only");
        assert.equal(statusData.archiveSync?.archiveMode, "local_only");
        assert.equal(statusData.archiveSync?.pendingCount, 0);

        const statusText = await runSourceCliCommand({
          args: ["status", createdSid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: badHubEnv,
        });
        assert.equal(statusText.exitCode, 0, statusText.stderr);
        assert.ok(statusText.stdout.includes("local_only"));

        // 5. Verify doctor text & JSON include outbox, storage, timings, and worker pool.
        const doctorText = await runSourceCliCommand({
          args: ["doctor", "--refresh", "--output", "text"],
          cwd: envCtx.repoDir,
          env: badHubEnv,
        });
        assert.equal(doctorText.exitCode, 0, doctorText.stderr);
        assert.ok(doctorText.stdout.includes("Outbox:"));
        assert.ok(doctorText.stdout.includes("PhaseTimings:"));
        assert.ok(doctorText.stdout.includes("Storage:"));

        const closed = await runSourceCliCommand({
          args: ["close", createdSid],
          cwd: envCtx.repoDir,
          env: badHubEnv,
        });
        assert.equal(closed.exitCode, 0, closed.stderr);
      },
    );
  });

  void it(
    "reports target_diverged milestones in logs and surfaces observedTarget/targetDivergence in JSON and --output text",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(
        t,
        {
          fakeConfig: {
            harnessVersion: "0.8.8",
            authenticated: true,
            models: [
              {
                model: "acme/shared-model",
                provider: "acme",
                supportedEfforts: ["low", "high"],
                defaultEffort: "high",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPrompt: "diverge-ok",
                observedTarget: {
                  provider: "fallback-acme",
                  model: "acme/fallback-model",
                  effort: "low",
                },
                resultText: "served-after-diverge",
              },
              {
                matchPrompt: "diverge-fail",
                observedTarget: {
                  provider: "fallback-acme",
                  model: "acme/fallback-model",
                  effort: "low",
                },
                failTurn: {
                  rpcCode: -32603,
                  message: "failed after divergence",
                },
              },
            ],
          },
        },
        async (envCtx) => {
          // 1. Foreground invoke --output text prints ObservedTarget + prominent divergence warning.
          const invokeTextRes = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--effort",
              "high",
              "--workspace",
              "inherit",
              "-p",
              "diverge-ok",
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(invokeTextRes.exitCode, 0, invokeTextRes.stderr);
          assert.ok(invokeTextRes.stdout.includes("ObservedTarget:"));
          assert.ok(invokeTextRes.stdout.includes("WARNING: Target diverged"));
          assert.ok(invokeTextRes.stdout.includes("acme/fallback-model"));
          const textSidMatch = /Session:\s+(\S+)/u.exec(invokeTextRes.stdout);
          const textSid = textSidMatch?.[1];
          assert.ok(textSid !== undefined);

          // 2. Structured JSON on invoke, logs, wait, and status exposes targetDivergence & target_diverged milestone.
          const invokeJsonRes = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--effort",
              "high",
              "--workspace",
              "inherit",
              "-p",
              "diverge-ok",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(invokeJsonRes.exitCode, 0, invokeJsonRes.stderr);
          const invData = parseStructuredData<{
            readonly sessionId: string;
            readonly turnId: string;
            readonly observedTarget?: {
              readonly provider?: string;
              readonly model?: string;
              readonly effort?: string;
            };
            readonly targetDivergence?: {
              readonly requested: {
                readonly model: string;
                readonly effort?: string;
              };
              readonly observed: {
                readonly provider?: string;
                readonly model?: string;
                readonly effort?: string;
              };
              readonly reason?: string;
            };
          }>(invokeJsonRes.stdout).data;
          assert.equal(invData.observedTarget?.model, "acme/fallback-model");
          assert.equal(
            invData.targetDivergence?.requested.model,
            "acme/shared-model",
          );
          assert.equal(
            invData.targetDivergence?.observed.model,
            "acme/fallback-model",
          );
          assert.equal(invData.targetDivergence?.observed.effort, "low");

          const logsJsonRes = await runSourceCliCommand({
            args: ["logs", invData.sessionId, "--tail", "30"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(logsJsonRes.exitCode, 0, logsJsonRes.stderr);
          const milestoneKinds = logsJsonRes.stdout
            .trim()
            .split(/\r?\n/u)
            .filter(Boolean)
            .map(
              (line) =>
                JSON.parse(line) as {
                  readonly kind: string;
                  readonly data?: { readonly kind?: string };
                },
            )
            .filter((item) => item.kind === "record")
            .map((item) => item.data?.kind);
          assert.ok(
            milestoneKinds.includes("target_diverged"),
            `Expected target_diverged milestone, got ${JSON.stringify(milestoneKinds)}`,
          );

          const waitJsonRes = await runSourceCliCommand({
            args: ["wait", invData.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(waitJsonRes.exitCode, 0, waitJsonRes.stderr);
          const waitData = parseStructuredData<{
            readonly turns: readonly {
              readonly targetDivergence?: {
                readonly observed: { readonly model?: string };
              };
            }[];
          }>(waitJsonRes.stdout).data;
          assert.equal(
            waitData.turns[0]?.targetDivergence?.observed.model,
            "acme/fallback-model",
          );

          const waitTextRes = await runSourceCliCommand({
            args: ["wait", invData.turnId, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(waitTextRes.exitCode, 0, waitTextRes.stderr);
          assert.ok(waitTextRes.stdout.includes("WARNING: Target diverged"));

          const statusSessionText = await runSourceCliCommand({
            args: ["status", invData.sessionId, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(statusSessionText.exitCode, 0, statusSessionText.stderr);
          assert.ok(statusSessionText.stdout.includes("ObservedTarget:"));
          assert.ok(
            statusSessionText.stdout.includes("WARNING: Target diverged"),
          );

          const statusTurnJson = await runSourceCliCommand({
            args: ["status", invData.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(statusTurnJson.exitCode, 0, statusTurnJson.stderr);
          const turnData = parseStructuredData<{
            readonly turn: {
              readonly targetDivergence?: {
                readonly observed: { readonly model?: string };
              };
            };
          }>(statusTurnJson.stdout).data;
          assert.equal(
            turnData.turn.targetDivergence?.observed.model,
            "acme/fallback-model",
          );

          // 3. Failed turn after divergence also surfaces targetDivergence in failure JSON and text.
          const sendFailText = await runSourceCliCommand({
            args: [
              "send",
              invData.sessionId,
              "-p",
              "diverge-fail",
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(sendFailText.exitCode, 1);
          assert.ok(sendFailText.stderr.includes("WARNING: Target diverged"));

          const sendFailJson = await runSourceCliCommand({
            args: ["send", invData.sessionId, "-p", "diverge-fail"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(sendFailJson.exitCode, 1);
          const failPayload = JSON.parse(sendFailJson.stderr) as {
            readonly data: {
              readonly targetDivergence?: {
                readonly observed: { readonly model?: string };
              };
            };
          };
          assert.equal(
            failPayload.data.targetDivergence?.observed.model,
            "acme/fallback-model",
          );

          for (const sid of [textSid, invData.sessionId]) {
            const closeRes = await runSourceCliCommand({
              args: ["close", sid],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(closeRes.exitCode, 0, closeRes.stderr);
          }
        },
      );
    },
  );

  void it(
    "does not emit false target_diverged when Codex thread/start returns default effort before turn/start applies requested effort",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const mockCodexPath = path.join(envCtx.binDir, "codex");
        writeFileSync(
          mockCodexPath,
          `#!${process.execPath}
import { createInterface } from "node:readline";
let threadSeq = 0;
let turnSeq = 0;
function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
}
function notify(method, params) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\\n");
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const txt = line.trim();
  if (!txt) return;
  const msg = JSON.parse(txt);
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "codex-cli/0.177.0 (Linux)" });
  } else if (msg.method === "account/read") {
    reply(msg.id, { account: null, requiresOpenaiAuth: false });
  } else if (msg.method === "config/read") {
    reply(msg.id, { config: { model_provider: "openai" }, origins: {} });
  } else if (msg.method === "model/list") {
    reply(msg.id, {
      data: [{
        id: "gpt-5.4",
        model: "gpt-5.4",
        displayName: "GPT 5.4",
        hidden: false,
        supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "high" }],
        defaultReasoningEffort: "medium",
      }],
      nextCursor: null,
    });
  } else if (msg.method === "thread/start") {
    const tid = "thr_cdx_default_" + String(++threadSeq);
    reply(msg.id, {
      thread: { id: tid, cliVersion: "0.177.0", cwd: msg.params.cwd, modelProvider: "openai" },
      model: msg.params.model,
      modelProvider: "openai",
      reasoningEffort: "medium",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      cwd: msg.params.cwd,
      sandbox: { type: "dangerFullAccess" },
    });
  } else if (msg.method === "turn/start") {
    const tid = msg.params.threadId;
    const turnId = "trn_cdx_default_" + String(++turnSeq);
    const appliedEffort = typeof msg.params.effort === "string" ? msg.params.effort : "medium";
    reply(msg.id, { turn: { id: turnId, items: [], status: "inProgress" } });
    notify("turn/started", { threadId: tid, turn: { id: turnId, items: [], status: "inProgress" } });
    notify("thread/settings/updated", {
      threadId: tid,
      threadSettings: { model: "gpt-5.4", modelProvider: "openai", effort: appliedEffort },
    });
    notify("item/completed", {
      threadId: tid,
      turnId,
      item: { id: "msg_1", type: "agentMessage", text: "Applied requested effort cleanly", phase: "final_answer" },
    });
    notify("turn/completed", {
      threadId: tid,
      turn: { id: turnId, items: [], itemsView: "summary", status: "completed" },
    });
  }
});
`,
          "utf8",
        );
        chmodSync(mockCodexPath, 0o755);

        const invRes = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "codex",
            "--model",
            "gpt-5.4",
            "--effort",
            "high",
            "--workspace",
            "inherit",
            "-p",
            "pre-dispatch-default",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invRes.exitCode, 0, invRes.stderr);
        const invData = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly observedTarget?: { readonly effort?: string };
          readonly targetDivergence?: unknown;
        }>(invRes.stdout).data;
        assert.equal(invData.observedTarget?.effort, "high");
        assert.equal(invData.targetDivergence, undefined);

        const waitRes = await runSourceCliCommand({
          args: ["wait", invData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitRes.exitCode, 0, waitRes.stderr);
        const waitData = parseStructuredData<{
          readonly turns: readonly {
            readonly observedTarget?: { readonly effort?: string };
            readonly targetDivergence?: unknown;
          }[];
        }>(waitRes.stdout).data;
        assert.equal(waitData.turns[0]?.observedTarget?.effort, "high");
        assert.equal(waitData.turns[0]?.targetDivergence, undefined);

        const statusTextRes = await runSourceCliCommand({
          args: ["status", invData.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusTextRes.exitCode, 0, statusTextRes.stderr);
        assert.ok(statusTextRes.stdout.includes("ObservedTarget:"));
        assert.ok(statusTextRes.stdout.includes("effort=high"));
        assert.equal(
          statusTextRes.stdout.includes("WARNING: Target diverged"),
          false,
        );

        const logsRes = await runSourceCliCommand({
          args: ["logs", invData.sessionId, "--tail", "50"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsRes.exitCode, 0, logsRes.stderr);
        const divergedMilestones = logsRes.stdout
          .trim()
          .split(/\r?\n/u)
          .filter(Boolean)
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly kind: string;
                readonly data?: { readonly kind?: string };
              },
          )
          .filter(
            (item) =>
              item.kind === "record" && item.data?.kind === "target_diverged",
          );
        assert.equal(
          divergedMilestones.length,
          0,
          `Expected zero target_diverged milestones, got ${JSON.stringify(divergedMilestones)}`,
        );

        const closeRes = await runSourceCliCommand({
          args: ["close", invData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeRes.exitCode, 0, closeRes.stderr);
      });
    },
  );

  void it(
    "isolates per-turn observedTarget across multi-turn sessions when Turn 1 diverges and Turn 2 handshakes minimal identity or omits model/effort",
    { timeout: 90_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const mockOcPath = path.join(envCtx.binDir, "opencode");
        writeFileSync(
          mockOcPath,
          `#!${process.execPath}
import http from "node:http";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("opencode v2.4.5\\n");
  process.exit(0);
}
if (args[0] !== "serve") {
  process.exit(2);
}

const password = process.env.OPENCODE_PASSWORD || "";
const expectedAuth = "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64");
const sseClients = new Set();
let sesSeq = 0;

function emitSse(evt) {
  const payload = "data: " + JSON.stringify(evt) + "\\n\\n";
  for (const res of sseClients) {
    if (!res.destroyed) res.write(payload);
  }
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const txt = Buffer.concat(chunks).toString("utf8").trim();
      resolve(txt ? JSON.parse(txt) : {});
    });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end();
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  if (u.pathname === "/api/info") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
    return;
  }
  if (u.pathname === "/api/event") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "evt_0", type: "server.connected", data: { stream: "s1" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [{ id: "builtin", features: { server: true }, state: { status: "active" } }] }));
    return;
  }
  if (u.pathname === "/api/provider") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [
        { id: "acme", activation: "enabled" },
        { id: "fallback", activation: "enabled" },
      ],
    }));
    return;
  }
  if (u.pathname === "/api/model/default") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { providerID: "acme", id: "shared-model" } }));
    return;
  }
  if (u.pathname === "/api/model") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      data: [
        {
          id: "shared-model",
          modelID: "shared-model",
          providerID: "acme",
          name: "Shared Model",
          type: "chat",
          enabled: true,
          status: "active",
          variants: [{ id: "low" }, { id: "high" }],
          cost: [],
        },
        {
          id: "fallback-model",
          modelID: "fallback-model",
          providerID: "fallback",
          name: "Fallback Model",
          type: "chat",
          enabled: true,
          status: "active",
          variants: [{ id: "low" }],
          cost: [],
        },
      ],
    }));
    return;
  }
  if (u.pathname === "/api/experimental/usage/limits") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { budgets: [] } }));
    return;
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    const sid = "ses_oc_iso_" + String(++sesSeq);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: sid, location: body.location } }));
    return;
  }
  const sesGetMatch = /^\\/api\\/session\\/([^/]+)$/.exec(u.pathname);
  if (req.method === "GET" && sesGetMatch) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: decodeURIComponent(sesGetMatch[1]) } }));
    return;
  }
  const msgListMatch = /^\\/api\\/session\\/([^/]+)\\/message$/.exec(u.pathname);
  if (req.method === "GET" && msgListMatch) {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: [] }));
    return;
  }
  const promptMatch = /^\\/api\\/session\\/([^/]+)\\/prompt$/.exec(u.pathname);
  if (req.method === "POST" && promptMatch) {
    const sid = decodeURIComponent(promptMatch[1]);
    const body = await readJson(req);
    const text = String(body.text || "");
    const inbId = "inb_" + sid + "_" + String(Date.now());
    const msgId = "msg_" + sid + "_" + String(Date.now());
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ data: { id: inbId, sessionID: sid } }));
    emitSse({ id: "e1", type: "session.execution.started", data: { sessionID: sid } });
    emitSse({ id: "e2", type: "session.inbox.delivered", data: { sessionID: sid, inboxID: inbId } });
    if (text === "turn1-diverge") {
      emitSse({
        id: "e3",
        type: "session.step.started",
        data: { sessionID: sid, assistantMessageID: msgId, model: { providerID: "fallback", id: "fallback-model", variant: "low" } },
      });
      emitSse({ id: "e4", type: "session.text.ended", data: { sessionID: sid, assistantMessageID: msgId, ordinal: 0, text: "turn1 diverged" } });
      emitSse({ id: "e5", type: "session.execution.succeeded", data: { sessionID: sid } });
    } else if (text === "step1-diverge-then-step2-revert") {
      emitSse({
        id: "e3_s1",
        type: "session.step.started",
        data: { sessionID: sid, assistantMessageID: msgId + "_s1", model: { providerID: "fallback", id: "fallback-model", variant: "low" } },
      });
      await new Promise((r) => setTimeout(r, 20));
      emitSse({
        id: "e3_s2",
        type: "session.step.started",
        data: { sessionID: sid, assistantMessageID: msgId + "_s2", model: { providerID: "acme", id: "shared-model", variant: "high" } },
      });
      emitSse({ id: "e4", type: "session.text.ended", data: { sessionID: sid, assistantMessageID: msgId + "_s2", ordinal: 0, text: "step2 reverted" } });
      emitSse({ id: "e5", type: "session.execution.succeeded", data: { sessionID: sid } });
    } else if (text === "step1-diverge-then-revert-fail") {
      emitSse({
        id: "e3_f1",
        type: "session.step.started",
        data: { sessionID: sid, assistantMessageID: msgId + "_f1", model: { providerID: "fallback", id: "fallback-model", variant: "low" } },
      });
      await new Promise((r) => setTimeout(r, 20));
      emitSse({
        id: "e3_f2",
        type: "session.step.started",
        data: { sessionID: sid, assistantMessageID: msgId + "_f2", model: { providerID: "acme", id: "shared-model", variant: "high" } },
      });
      emitSse({ id: "e5", type: "session.execution.failed", data: { sessionID: sid, error: { name: "RuntimeError", message: "step2 failure after step1 divergence" } } });
    } else if (text === "turn2-handshake-then-requested") {
      emitSse({
        id: "e3",
        type: "session.step.started",
        data: { sessionID: sid, assistantMessageID: msgId, model: { providerID: "acme", id: "shared-model", variant: "high" } },
      });
      emitSse({ id: "e4", type: "session.text.ended", data: { sessionID: sid, assistantMessageID: msgId, ordinal: 0, text: "turn2 matched" } });
      emitSse({ id: "e5", type: "session.execution.succeeded", data: { sessionID: sid } });
    } else {
      emitSse({ id: "e4", type: "session.text.ended", data: { sessionID: sid, assistantMessageID: msgId, ordinal: 0, text: "turn2 omitted target" } });
      emitSse({ id: "e5", type: "session.execution.succeeded", data: { sessionID: sid } });
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + addr.port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => {
  server.closeAllConnections();
  server.close(() => process.exit(0));
});
`,
          "utf8",
        );
        chmodSync(mockOcPath, 0o755);

        const parseDivergedMilestones = (stdout: string) =>
          stdout
            .trim()
            .split(/\r?\n/u)
            .filter(Boolean)
            .map(
              (line) =>
                JSON.parse(line) as {
                  readonly kind: string;
                  readonly data?: {
                    readonly kind?: string;
                    readonly turnId?: string;
                  };
                },
            )
            .filter(
              (item) =>
                item.kind === "record" && item.data?.kind === "target_diverged",
            );

        // Case B1: Turn 1 diverges to fallback/low -> cold restart -> Turn 2 starts with { harnessVersion, nativeSessionId } handshake, then applies requested acme/shared-model (high).
        const t1B1 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "opencode",
            "--model",
            "acme/shared-model",
            "--effort",
            "high",
            "--workspace",
            "inherit",
            "-p",
            "turn1-diverge",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(t1B1.exitCode, 0, t1B1.stderr);
        const t1B1Data = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly targetDivergence?: {
            readonly observed: { readonly model?: string };
          };
        }>(t1B1.stdout).data;
        assert.equal(
          t1B1Data.targetDivergence?.observed.model,
          "fallback/fallback-model",
        );

        // Restart daemon so Turn 2 loads session with Turn 1's diverged session.observedTarget from SQLite.
        await envCtx.stopDaemonGracefully();

        const t2B1 = await runSourceCliCommand({
          args: [
            "send",
            t1B1Data.sessionId,
            "-p",
            "turn2-handshake-then-requested",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(t2B1.exitCode, 0, t2B1.stderr);
        const t2B1Data = parseStructuredData<{
          readonly turnId: string;
          readonly observedTarget?: {
            readonly provider?: string;
            readonly model?: string;
            readonly effort?: string;
          };
          readonly targetDivergence?: unknown;
        }>(t2B1.stdout).data;
        assert.equal(t2B1Data.observedTarget?.model, "acme/shared-model");
        assert.equal(t2B1Data.observedTarget?.effort, "high");
        assert.equal(t2B1Data.targetDivergence, undefined);

        const logsB1 = await runSourceCliCommand({
          args: ["logs", t1B1Data.sessionId, "--tail", "50"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsB1.exitCode, 0, logsB1.stderr);
        const divB1 = parseDivergedMilestones(logsB1.stdout);
        assert.equal(divB1.length, 1);
        assert.equal(divB1[0]?.data?.turnId, t1B1Data.turnId);

        // Case B2: Turn 1 diverges to fallback/low -> cold restart -> Turn 2 omits model/effort completely -> Turn 2 observedTarget leaves model/effort undefined without inheriting Turn 1.
        const t1B2 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "opencode",
            "--model",
            "acme/shared-model",
            "--effort",
            "high",
            "--workspace",
            "inherit",
            "-p",
            "turn1-diverge",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(t1B2.exitCode, 0, t1B2.stderr);
        const t1B2Data = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(t1B2.stdout).data;

        await envCtx.stopDaemonGracefully();

        const t2B2 = await runSourceCliCommand({
          args: ["send", t1B2Data.sessionId, "-p", "turn2-omit-model-effort"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(t2B2.exitCode, 0, t2B2.stderr);
        const t2B2Data = parseStructuredData<{
          readonly turnId: string;
          readonly observedTarget?: {
            readonly harnessVersion?: string;
            readonly provider?: string;
            readonly model?: string;
            readonly effort?: string;
            readonly nativeSessionId?: string;
          };
          readonly targetDivergence?: unknown;
        }>(t2B2.stdout).data;
        assert.equal(t2B2Data.observedTarget?.harnessVersion, "2.4.5");
        assert.ok(t2B2Data.observedTarget?.nativeSessionId !== undefined);
        assert.equal(t2B2Data.observedTarget?.provider, undefined);
        assert.equal(t2B2Data.observedTarget?.model, undefined);
        assert.equal(t2B2Data.observedTarget?.effort, undefined);
        assert.equal(t2B2Data.targetDivergence, undefined);

        const logsB2 = await runSourceCliCommand({
          args: ["logs", t1B2Data.sessionId, "--tail", "50"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsB2.exitCode, 0, logsB2.stderr);
        const divB2 = parseDivergedMilestones(logsB2.stdout);
        assert.equal(divB2.length, 1);
        assert.equal(divB2[0]?.data?.turnId, t1B2Data.turnId);

        for (const sid of [t1B1Data.sessionId, t1B2Data.sessionId]) {
          const closeRes = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closeRes.exitCode, 0, closeRes.stderr);
        }

        // Case C: Within a single turn, Step 1 diverges explicitly (writing targetDivergence + target_diverged milestone + running outbox row),
        // then Step 2 reverts to the requested target before completing OR failing. Terminal Turn MUST retain targetDivergence and
        // idempotent Hub replay MUST yield zero 409 conflicts.
        await envCtx.stopDaemonGracefully();
        const holdProxy = http.createServer((_req, res) => {
          res.statusCode = 503;
          res.end();
        });
        await new Promise<void>((resolve) =>
          holdProxy.listen(0, "127.0.0.1", resolve),
        );
        const holdAddr = holdProxy.address();
        assert.ok(holdAddr !== null && typeof holdAddr !== "string");
        const holdHubUrl = `http://127.0.0.1:${String(holdAddr.port)}`;
        const hubTempDir = mkdtempSync(
          path.join(tmpdir(), "star-mono-div-hub-"),
        );
        const hubEntry = fileURLToPath(import.meta.resolve("@star/api/server"));
        const hubProc = spawn(
          process.execPath,
          ["--disable-warning=ExperimentalWarning", hubEntry],
          {
            env: {
              ...process.env,
              PORT: "0",
              HOST: "127.0.0.1",
              STAR_HUB_DB_PATH: path.join(hubTempDir, "hub.sqlite"),
              STAR_HUB_INGEST_TOKEN: "mono-ingest-token",
              STAR_HUB_READ_TOKEN: "mono-read-token",
            },
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        try {
          const realHubUrl = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error("Hub start timeout")),
              10_000,
            );
            const rl = createInterface({ input: hubProc.stdout });
            rl.on("line", (line) => {
              const match = /Hub API listening on (https?:\/\/[^\s]+)/u.exec(
                line,
              );
              if (match?.[1] !== undefined) {
                clearTimeout(timer);
                rl.close();
                resolve(match[1]);
              }
            });
          });

          const heldHubEnv: Record<string, string> = {
            ...envCtx.env,
            STAR_HUB_INGEST_URL: holdHubUrl,
            STAR_HUB_INGEST_TOKEN: "mono-ingest-token",
          };

          const revertCompleteRes = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "opencode",
              "--model",
              "acme/shared-model",
              "--effort",
              "high",
              "--workspace",
              "inherit",
              "-p",
              "step1-diverge-then-step2-revert",
            ],
            cwd: envCtx.repoDir,
            env: heldHubEnv,
          });
          assert.equal(revertCompleteRes.exitCode, 0, revertCompleteRes.stderr);
          const revertCompleteData = parseStructuredData<{
            readonly sessionId: string;
            readonly turnId: string;
            readonly observedTarget?: {
              readonly provider?: string;
              readonly model?: string;
              readonly effort?: string;
            };
            readonly targetDivergence?: {
              readonly observed: {
                readonly provider?: string;
                readonly model?: string;
                readonly effort?: string;
              };
            };
          }>(revertCompleteRes.stdout).data;
          assert.equal(
            revertCompleteData.observedTarget?.model,
            "acme/shared-model",
          );
          assert.equal(revertCompleteData.observedTarget?.effort, "high");
          assert.equal(
            revertCompleteData.targetDivergence?.observed.model,
            "fallback/fallback-model",
          );
          assert.equal(
            revertCompleteData.targetDivergence?.observed.effort,
            "low",
          );

          const revertCompleteStatus = await runSourceCliCommand({
            args: ["status", revertCompleteData.sessionId],
            cwd: envCtx.repoDir,
            env: heldHubEnv,
          });
          assert.equal(revertCompleteStatus.exitCode, 0);
          assert.deepStrictEqual(
            parseStructuredData<{
              readonly latestTurn?: { readonly targetDivergence?: unknown };
            }>(revertCompleteStatus.stdout).data.latestTurn?.targetDivergence,
            revertCompleteData.targetDivergence,
          );

          const revertCompleteLogs = await runSourceCliCommand({
            args: ["logs", revertCompleteData.sessionId, "--tail", "50"],
            cwd: envCtx.repoDir,
            env: heldHubEnv,
          });
          assert.equal(revertCompleteLogs.exitCode, 0);
          const completeMilestones = parseDivergedMilestones(
            revertCompleteLogs.stdout,
          );
          assert.equal(completeMilestones.length, 1);
          assert.equal(
            completeMilestones[0]?.data?.turnId,
            revertCompleteData.turnId,
          );

          const revertFailRes = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "opencode",
              "--model",
              "acme/shared-model",
              "--effort",
              "high",
              "--workspace",
              "inherit",
              "-p",
              "step1-diverge-then-revert-fail",
            ],
            cwd: envCtx.repoDir,
            env: heldHubEnv,
          });
          assert.notEqual(revertFailRes.exitCode, 0);
          const failListRes = await runSourceCliCommand({
            args: ["list"],
            cwd: envCtx.repoDir,
            env: heldHubEnv,
          });
          assert.equal(failListRes.exitCode, 0);
          const failedSess = parseStructuredData<{
            readonly items: readonly {
              readonly sessionId: string;
              readonly createdAt: string;
            }[];
          }>(failListRes.stdout).data.items.find(
            (s) =>
              s.sessionId !== t1B1Data.sessionId &&
              s.sessionId !== t1B2Data.sessionId &&
              s.sessionId !== revertCompleteData.sessionId,
          );
          assert.ok(failedSess !== undefined);
          const revertFailStatus = await runSourceCliCommand({
            args: ["status", failedSess.sessionId],
            cwd: envCtx.repoDir,
            env: heldHubEnv,
          });
          assert.equal(revertFailStatus.exitCode, 0);
          const failLastTurn = parseStructuredData<{
            readonly latestTurn?: {
              readonly turnId: string;
              readonly status: string;
              readonly targetDivergence?: {
                readonly observed: {
                  readonly model?: string;
                  readonly effort?: string;
                };
              };
            };
          }>(revertFailStatus.stdout).data.latestTurn;
          assert.equal(failLastTurn?.status, "failed");
          assert.equal(
            failLastTurn?.targetDivergence?.observed.model,
            "fallback/fallback-model",
          );
          assert.equal(failLastTurn?.targetDivergence?.observed.effort, "low");

          for (const sid of [
            revertCompleteData.sessionId,
            failedSess.sessionId,
          ]) {
            const closeRes = await runSourceCliCommand({
              args: ["close", sid],
              cwd: envCtx.repoDir,
              env: heldHubEnv,
            });
            assert.equal(closeRes.exitCode, 0, closeRes.stderr);
          }

          await envCtx.stopDaemonGracefully();
          const localStorage = new StarStorage({
            dbPath: path.join(envCtx.stateDir, "star.sqlite"),
            stateDir: envCtx.stateDir,
            nodeId: "inspect-mono-div",
          });
          try {
            const batchSnapshot = localStorage.readPendingOutboxBatch({
              targetHubUrl: holdHubUrl,
            });
            assert.ok(batchSnapshot !== undefined);
            for (const targetTurnId of [
              revertCompleteData.turnId,
              failLastTurn.turnId,
            ]) {
              const turnRows = batchSnapshot.request.facts.filter(
                (t) =>
                  t.factType === "turn_observation" &&
                  t.subject.turnId === targetTurnId,
              ) as Extract<
                (typeof batchSnapshot.request.facts)[number],
                { factType: "turn_observation" }
              >[];
              const firstDivergedIdx = turnRows.findIndex(
                (t) => t.payload.targetDivergence !== undefined,
              );
              assert.ok(turnRows.length >= 2);
              assert.ok(firstDivergedIdx >= 0);
              assert.notEqual(turnRows.at(-1)?.payload.status, "running");
              assert.ok(
                turnRows
                  .slice(firstDivergedIdx)
                  .every((t) => t.payload.targetDivergence !== undefined),
                `expected all post-divergence outbox turn snapshots for ${targetTurnId} to preserve targetDivergence`,
              );
            }

            // Deliver once AND replay identically (simulating dropped ACK): HubStorage.ingestBatch must return ZERO 409 conflicts!
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const ingestRes = await fetch(
                `${realHubUrl}/api/v2/ingest/batch`,
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer mono-ingest-token",
                    "content-type": "application/json",
                  },
                  body: JSON.stringify(batchSnapshot.request),
                },
              );
              assert.equal(ingestRes.status, 200);
              const ingestBody = (await ingestRes.json()) as {
                readonly conflicts: readonly unknown[];
              };
              assert.deepStrictEqual(ingestBody.conflicts, []);
            }

            const hubTurnRes = await fetch(
              `${realHubUrl}/api/v2/turns/${encodeURIComponent(revertCompleteData.turnId)}`,
              { headers: { authorization: "Bearer mono-read-token" } },
            );
            assert.equal(hubTurnRes.status, 200);
            const hubTurnBody = (await hubTurnRes.json()) as {
              readonly turn: { readonly targetDivergence?: unknown };
            };
            assert.deepStrictEqual(
              hubTurnBody.turn.targetDivergence,
              revertCompleteData.targetDivergence,
            );
          } finally {
            localStorage.close();
          }
        } finally {
          holdProxy.close();
          hubProc.kill("SIGTERM");
          await new Promise((r) => hubProc.once("close", r));
          rmSync(hubTempDir, { recursive: true, force: true });
        }
      });
    },
  );

  void it(
    "dispatches verbatim multiline, quoted, non-ASCII, and trailing-newline prompts via --prompt-stdin for invoke and send (foreground and --detach)",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const turnExecLogPath = path.join(envCtx.rootDir, "turn-exec.jsonl");
        const trickyPrompt =
          '   leading spaces\nline 2 \'single\' and "double" quotes\n```ts\nconst greeting = "你好世界 🌍";\n```\ntrailing spaces   \n\n';
        const sendFgPrompt =
          "  follow-up line1\r\nline2 'ok' \"yes\" 日本語 🚀\n";
        const subprocInvokePrompt = "\tindented\n```\ncode block\n```\nend\n";
        const subprocSendPrompt = "  subproc send\nwith trailing newline\n";

        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: trickyPrompt,
              resultText: "matched-tricky-exact",
            },
            {
              matchPrompt: sendFgPrompt,
              resultText: "matched-send-fg-exact",
            },
            {
              matchPrompt: subprocInvokePrompt,
              resultText: "matched-subproc-invoke-exact",
            },
            {
              matchPrompt: subprocSendPrompt,
              resultText: "matched-subproc-send-exact",
            },
            {
              failTurn: {
                rpcCode: -32602,
                message: "prompt did not match verbatim",
              },
            },
          ],
        });

        // 1. Chunked Uint8Array stream splitting multibyte UTF-8 characters on invoke --detach.
        const rawBytes = Buffer.from(trickyPrompt, "utf8");
        const chunkedUtf8Stdin: AsyncIterable<Uint8Array> = {
          async *[Symbol.asyncIterator]() {
            const step = 7;
            for (let offset = 0; offset < rawBytes.length; offset += step) {
              yield rawBytes.subarray(
                offset,
                Math.min(offset + step, rawBytes.length),
              );
            }
          },
        };

        const detInvoke = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--prompt-stdin",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: chunkedUtf8Stdin,
        });
        assert.equal(detInvoke.exitCode, 0, detInvoke.stderr);
        const detInvokeParsed = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly status: string;
        }>(detInvoke.stdout);
        assert.equal(detInvokeParsed.variant, "accepted");

        const waitDetInvoke = await runSourceCliCommand({
          args: ["wait", detInvokeParsed.data.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitDetInvoke.exitCode, 0, waitDetInvoke.stderr);

        const statusDetInvoke = await runSourceCliCommand({
          args: ["status", detInvokeParsed.data.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusDetInvoke.exitCode, 0, statusDetInvoke.stderr);
        const statusDetData = parseStructuredData<{
          readonly turn: {
            readonly status: string;
            readonly promptText?: string;
            readonly resultText?: string;
          };
        }>(statusDetInvoke.stdout).data;
        assert.equal(statusDetData.turn.status, "completed");
        assert.equal(statusDetData.turn.promptText, trickyPrompt);
        assert.equal(statusDetData.turn.resultText, "matched-tricky-exact");

        const transcriptRes = await runSourceCliCommand({
          args: ["transcript", detInvokeParsed.data.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(transcriptRes.exitCode, 0, transcriptRes.stderr);
        const userEntryIndex = parseStructuredData<{
          readonly items: readonly {
            readonly entryId: string;
            readonly kind: string;
            readonly turnId?: string;
          }[];
        }>(transcriptRes.stdout).data.items.find(
          (e) =>
            e.kind === "user_prompt" &&
            e.turnId === detInvokeParsed.data.turnId,
        );
        assert.ok(userEntryIndex !== undefined);
        const entryRes = await runSourceCliCommand({
          args: [
            "entry",
            userEntryIndex.entryId,
            "--session",
            detInvokeParsed.data.sessionId,
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(entryRes.exitCode, 0, entryRes.stderr);
        assert.equal(
          parseStructuredData<{ readonly contentText?: string }>(
            entryRes.stdout,
          ).data.contentText,
          trickyPrompt,
        );

        // 2. Foreground `send` on that existing session via --prompt-stdin (preserving CRLF + trailing newline).
        const fgSend = await runSourceCliCommand({
          args: ["send", detInvokeParsed.data.sessionId, "--prompt-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: sendFgPrompt,
        });
        assert.equal(fgSend.exitCode, 0, fgSend.stderr);
        const fgSendParsed = parseStructuredData<{
          readonly turnId: string;
          readonly status: string;
          readonly resultText?: string;
        }>(fgSend.stdout);
        assert.equal(fgSendParsed.variant, "completed");
        assert.equal(fgSendParsed.data.resultText, "matched-send-fg-exact");

        const statusFgSend = await runSourceCliCommand({
          args: ["status", fgSendParsed.data.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusFgSend.exitCode, 0, statusFgSend.stderr);
        assert.equal(
          parseStructuredData<{
            readonly turn: { readonly promptText?: string };
          }>(statusFgSend.stdout).data.turn.promptText,
          sendFgPrompt,
        );

        // 3. Real subprocess piping via spawnCliProcess: foreground `invoke` and `--detach` `send`.
        const cliEntry = path.join(packageRoot, "src", "cli.ts");
        const nodePrefix = [
          "--disable-warning=ExperimentalWarning",
          "--conditions=source",
          cliEntry,
        ];
        const subInvoke = await spawnCliProcess({
          executable: process.execPath,
          prefix: nodePrefix,
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--prompt-stdin",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: subprocInvokePrompt,
        });
        assert.equal(subInvoke.exitCode, 0, subInvoke.stderr);
        const subInvokeData = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly resultText?: string;
        }>(subInvoke.stdout).data;
        assert.equal(subInvokeData.resultText, "matched-subproc-invoke-exact");

        const createdRes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(createdRes.exitCode, 0, createdRes.stderr);
        const createdSid = parseStructuredData<{ readonly sessionId: string }>(
          createdRes.stdout,
        ).data.sessionId;

        const subSendDetach = await spawnCliProcess({
          executable: process.execPath,
          prefix: nodePrefix,
          args: ["send", createdSid, "--prompt-stdin", "--detach"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: subprocSendPrompt,
        });
        assert.equal(subSendDetach.exitCode, 0, subSendDetach.stderr);
        const subSendData = parseStructuredData<{ readonly turnId: string }>(
          subSendDetach.stdout,
        ).data;
        const waitSubSend = await runSourceCliCommand({
          args: ["wait", subSendData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitSubSend.exitCode, 0, waitSubSend.stderr);

        const execLog = readFileSync(turnExecLogPath, "utf8")
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                readonly sessionId: string;
                readonly prompt: string;
              },
          );
        assert.deepStrictEqual(
          execLog.map((entry) => entry.prompt),
          [trickyPrompt, sendFgPrompt, subprocInvokePrompt, subprocSendPrompt],
        );

        for (const sid of [
          detInvokeParsed.data.sessionId,
          subInvokeData.sessionId,
          createdSid,
        ]) {
          const closed = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closed.exitCode, 0, closed.stderr);
        }
      });
    },
  );

  void it(
    "rejects empty, TTY, oversized, failing, managed, and aborted --prompt-stdin inputs without dispatching turns",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const turnExecLogPath = path.join(envCtx.rootDir, "reject-exec.jsonl");
        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [{ resultText: "should-not-execute" }],
        });

        // Create an open session so we can verify `send --prompt-stdin` rejection leaves turnCount=0.
        const created = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(created.exitCode, 0, created.stderr);
        const sessionId = parseStructuredData<{ readonly sessionId: string }>(
          created.stdout,
        ).data.sessionId;

        const coldStateDir = path.join(envCtx.rootDir, "stdin-reject-cold");
        const coldSockDir = mkdtempSync(path.join(tmpdir(), "src-"));
        const coldEnv = {
          ...envCtx.env,
          STAR_STATE_DIR: coldStateDir,
          STAR_SOCKET_PATH: path.join(coldSockDir, "d.sock"),
        };

        try {
          // 1. Empty 0-byte stdin (string, empty AsyncIterable, subprocess empty pipe, subprocess closed/ignored stdin).
          const emptyIter: AsyncIterable<Uint8Array> = {
            async *[Symbol.asyncIterator]() {
              yield new Uint8Array(0);
            },
          };
          for (const emptyInput of ["", emptyIter]) {
            const emptyInvoke = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "inherit",
                "--prompt-stdin",
              ],
              cwd: envCtx.repoDir,
              env: coldEnv,
              stdin: emptyInput,
            });
            assert.equal(emptyInvoke.exitCode, 1);
            assert.equal(emptyInvoke.stdout, "");
            const err = JSON.parse(emptyInvoke.stderr) as {
              readonly variant: string;
              readonly data: { readonly code: string };
            };
            assert.equal(err.variant, "rejected");
            assert.equal(err.data.code, "INVALID_ARGUMENT");
          }

          const emptySendText = await runSourceCliCommand({
            args: ["send", sessionId, "--prompt-stdin", "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: "",
          });
          assert.equal(emptySendText.exitCode, 1);
          assert.equal(emptySendText.stdout, "");
          assert.throws(() => JSON.parse(emptySendText.stderr));
          assert.match(emptySendText.stderr, /empty/iu);

          // Real subprocess with empty stdin and with ignored stdin (/dev/null EOF).
          const cliEntry = path.join(packageRoot, "src", "cli.ts");
          const nodePrefix = [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            cliEntry,
          ];
          const subEmpty = await spawnCliProcess({
            executable: process.execPath,
            prefix: nodePrefix,
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
            ],
            cwd: envCtx.repoDir,
            env: coldEnv,
            stdin: "",
          });
          assert.equal(subEmpty.exitCode, 1);
          assert.equal(
            (
              JSON.parse(subEmpty.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "INVALID_ARGUMENT",
          );

          const subIgnored = await spawnCliProcess({
            executable: process.execPath,
            prefix: nodePrefix,
            args: ["send", sessionId, "--prompt-stdin"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(subIgnored.exitCode, 1);
          assert.equal(
            (
              JSON.parse(subIgnored.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "INVALID_ARGUMENT",
          );

          // 2. Interactive TTY stdin must reject immediately without reading or hanging.
          let ttyIteratorCalled = false;
          const ttyStdin = Object.assign(
            {
              [Symbol.asyncIterator]() {
                ttyIteratorCalled = true;
                return {
                  async next() {
                    return { value: undefined, done: true as const };
                  },
                };
              },
            },
            { isTTY: true },
          );
          const ttyInvoke = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
            ],
            cwd: envCtx.repoDir,
            env: coldEnv,
            stdin: ttyStdin,
          });
          assert.equal(ttyInvoke.exitCode, 1);
          assert.equal(ttyIteratorCalled, false);
          assert.equal(
            (
              JSON.parse(ttyInvoke.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "INVALID_ARGUMENT",
          );

          const ttySend = await runSourceCliCommand({
            args: ["send", sessionId, "--prompt-stdin"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: ttyStdin,
          });
          assert.equal(ttySend.exitCode, 1);
          assert.equal(ttyIteratorCalled, false);

          // 3. Stream read error after partial chunk fails with exit 1 (never 70) and never leaks partial content.
          const failingStdin: AsyncIterable<string> = {
            [Symbol.asyncIterator]() {
              let count = 0;
              return {
                async next() {
                  count += 1;
                  if (count === 1) {
                    return {
                      value: "partial_prompt_secret_marker_",
                      done: false,
                    };
                  }
                  throw new Error("simulated stdin EIO");
                },
                async return() {
                  return { value: undefined, done: true };
                },
              };
            },
          };
          const streamErrInvoke = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
            ],
            cwd: envCtx.repoDir,
            env: coldEnv,
            stdin: failingStdin,
          });
          assert.equal(streamErrInvoke.exitCode, 1);
          assert.equal(
            streamErrInvoke.stderr.includes("partial_prompt_secret_marker_"),
            false,
          );
          assert.equal(
            (
              JSON.parse(streamErrInvoke.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "INVALID_ARGUMENT",
          );

          // 4. Oversized stdin (> 16 MiB) stops stream and rejects without dispatching.
          let oversizedReturned = false;
          const bigChunk = new Uint8Array(4 * 1024 * 1024);
          const oversizedStdin: AsyncIterable<Uint8Array> = {
            [Symbol.asyncIterator]() {
              let count = 0;
              return {
                async next() {
                  count += 1;
                  if (count <= 5) {
                    return { value: bigChunk, done: false };
                  }
                  return { value: undefined, done: true };
                },
                async return() {
                  oversizedReturned = true;
                  return { value: undefined, done: true };
                },
              };
            },
          };
          const oversizedRes = await runSourceCliCommand({
            args: ["send", sessionId, "--prompt-stdin"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: oversizedStdin,
          });
          assert.equal(oversizedRes.exitCode, 1);
          assert.equal(oversizedReturned, true);
          assert.equal(
            (
              JSON.parse(oversizedRes.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "INVALID_ARGUMENT",
          );

          // 5. Pre-accept AbortSignal (already aborted + mid-read abort on hanging stream + subprocess SIGTERM).
          const preAborted = new AbortController();
          preAborted.abort("SIGINT");
          let preAbortedStreamRead = false;
          const preAbortRes = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
            ],
            cwd: envCtx.repoDir,
            env: coldEnv,
            signal: preAborted.signal,
            stdin: {
              [Symbol.asyncIterator]() {
                preAbortedStreamRead = true;
                return {
                  async next() {
                    return { value: "unused", done: false };
                  },
                };
              },
            },
          });
          assert.equal(preAbortRes.exitCode, 1);
          assert.equal(preAbortedStreamRead, false);
          const preAbortBody = JSON.parse(preAbortRes.stderr) as {
            readonly variant: string;
            readonly data: { readonly code: string };
          };
          assert.equal(preAbortBody.variant, "aborted");
          assert.equal(preAbortBody.data.code, "OPERATION_ABORTED");

          const midReadAc = new AbortController();
          let midReadReturned = false;
          const hangingStdin: AsyncIterable<string> = {
            [Symbol.asyncIterator]() {
              let count = 0;
              let cancelPending: (() => void) | undefined;
              return {
                async next() {
                  count += 1;
                  if (count === 1) {
                    return { value: "partial_hanging_prompt", done: false };
                  }
                  return await new Promise<IteratorResult<string>>(
                    (resolve) => {
                      cancelPending = () =>
                        resolve({ value: undefined, done: true });
                    },
                  );
                },
                async return() {
                  midReadReturned = true;
                  cancelPending?.();
                  return { value: undefined, done: true };
                },
              };
            },
          };
          const midAbortPromise = runSourceCliCommand({
            args: ["send", sessionId, "--prompt-stdin"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: hangingStdin,
            signal: midReadAc.signal,
          });
          setTimeout(() => midReadAc.abort("SIGTERM"), 25);
          const midAbortRes = await midAbortPromise;
          assert.equal(midAbortRes.exitCode, 1);
          assert.equal(midReadReturned, true);
          const midAbortBody = JSON.parse(midAbortRes.stderr) as {
            readonly variant: string;
            readonly data: { readonly code: string };
          };
          assert.equal(midAbortBody.variant, "aborted");
          assert.equal(midAbortBody.data.code, "OPERATION_ABORTED");

          // Subprocess open stdin pipe + SIGTERM exits cleanly with exitCode 1 (not hanging or 70).
          const preloadPath = path.join(
            envCtx.rootDir,
            "prompt-stdin-preload.mjs",
          );
          writeFileSync(
            preloadPath,
            [
              'import fs from "node:fs";',
              'process.stdin.once("newListener", (event) => {',
              '  if (event === "readable" || event === "data") {',
              "    setImmediate(() => {",
              '      fs.writeSync(3, "ready\\n");',
              "    });",
              "  }",
              "});",
              "",
            ].join("\n"),
            "utf8",
          );
          const subChild = spawn(
            process.execPath,
            [
              "--disable-warning=ExperimentalWarning",
              "--conditions=source",
              "--import",
              preloadPath,
              cliEntry,
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
            ],
            {
              cwd: envCtx.repoDir,
              env: coldEnv,
              stdio: ["pipe", "pipe", "pipe", "pipe"],
            },
          );
          let subStdout = "";
          let subStderr = "";
          subChild.stdout?.setEncoding("utf8");
          subChild.stderr?.setEncoding("utf8");
          subChild.stdout?.on("data", (chunk: string) => {
            subStdout += chunk;
          });
          subChild.stderr?.on("data", (chunk: string) => {
            subStderr += chunk;
          });
          const readyPipe = subChild.stdio[3];
          const sigtermExit = await new Promise<{
            readonly code: number | null;
            readonly signal: NodeJS.Signals | null;
          }>((resolve, reject) => {
            const killer = setTimeout(() => {
              subChild.kill("SIGKILL");
              reject(
                new Error(
                  "CLI subprocess hung on --prompt-stdin read after SIGTERM",
                ),
              );
            }, 10_000);
            let readyBuf = "";
            let signaled = false;
            readyPipe?.on("data", (chunk: unknown) => {
              readyBuf += Buffer.isBuffer(chunk)
                ? chunk.toString("utf8")
                : String(chunk);
              if (!signaled && readyBuf.includes("ready")) {
                signaled = true;
                subChild.kill("SIGTERM");
              }
            });
            subChild.once("error", (err) => {
              clearTimeout(killer);
              reject(err);
            });
            subChild.once("close", (code, sig) => {
              clearTimeout(killer);
              resolve({ code, signal: sig });
            });
          });
          assert.equal(sigtermExit.signal, null);
          assert.equal(
            sigtermExit.code,
            1,
            `stdout=${subStdout} stderr=${subStderr}`,
          );
          const subAbortBody = JSON.parse(subStderr) as {
            readonly variant: string;
            readonly data: { readonly code: string };
          };
          assert.equal(subAbortBody.variant, "aborted");
          assert.equal(subAbortBody.data.code, "OPERATION_ABORTED");

          // 6. Existing inline `-p ""` validation still exits 2 (usageFailure).
          for (const emptyFlagArgs of [
            [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "-p",
              "",
            ],
            ["send", sessionId, "-p", ""],
          ]) {
            const emptyFlagRes = await runSourceCliCommand({
              args: emptyFlagArgs,
              cwd: envCtx.repoDir,
              env: coldEnv,
            });
            assert.equal(emptyFlagRes.exitCode, 2);
            assert.equal(
              (JSON.parse(emptyFlagRes.stderr) as { readonly kind: string })
                .kind,
              "usageFailure",
            );
          }

          // 6b. Reject invalid UTF-8 byte sequences on --prompt-stdin without dispatching or creating state.
          for (const badBytes of [
            Buffer.from([0xff, 0xfe]),
            Buffer.from("valid-prefix-", "utf8"),
          ].map((buf, idx) =>
            idx === 1 ? Buffer.concat([buf, Buffer.from([0xe4, 0xb8])]) : buf,
          )) {
            const makeInvalidUtf8Stream = (): AsyncIterable<Uint8Array> => ({
              async *[Symbol.asyncIterator]() {
                yield badBytes;
              },
            });
            const badInvokeRes = await runSourceCliCommand({
              args: [
                "invoke",
                "--harness",
                "mcode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "inherit",
                "--prompt-stdin",
              ],
              cwd: envCtx.repoDir,
              env: coldEnv,
              stdin: makeInvalidUtf8Stream(),
            });
            assert.equal(badInvokeRes.exitCode, 1);
            assert.equal(badInvokeRes.stdout, "");
            const badInvokeErr = JSON.parse(badInvokeRes.stderr) as {
              readonly variant: string;
              readonly data: { readonly code: string };
            };
            assert.equal(badInvokeErr.variant, "rejected");
            assert.equal(badInvokeErr.data.code, "INVALID_ARGUMENT");

            const badSendRes = await runSourceCliCommand({
              args: ["send", sessionId, "--prompt-stdin"],
              cwd: envCtx.repoDir,
              env: envCtx.env,
              stdin: makeInvalidUtf8Stream(),
            });
            assert.equal(badSendRes.exitCode, 1);
            assert.equal(badSendRes.stdout, "");
            const badSendErr = JSON.parse(badSendRes.stderr) as {
              readonly variant: string;
              readonly data: { readonly code: string };
            };
            assert.equal(badSendErr.variant, "rejected");
            assert.equal(badSendErr.data.code, "INVALID_ARGUMENT");
          }

          const subBadUtf8Invoke = await spawnCliProcess({
            executable: process.execPath,
            prefix: nodePrefix,
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
            ],
            cwd: envCtx.repoDir,
            env: coldEnv,
            stdin: Buffer.from([0xff, 0xfe]),
          });
          assert.equal(subBadUtf8Invoke.exitCode, 1);
          assert.equal(subBadUtf8Invoke.stdout, "");
          assert.equal(
            (
              JSON.parse(subBadUtf8Invoke.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "INVALID_ARGUMENT",
          );

          const subBadUtf8Send = await spawnCliProcess({
            executable: process.execPath,
            prefix: nodePrefix,
            args: ["send", sessionId, "--prompt-stdin"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: Buffer.from([0xff, 0xfe]),
          });
          assert.equal(subBadUtf8Send.exitCode, 1);
          assert.equal(subBadUtf8Send.stdout, "");
          assert.equal(
            (
              JSON.parse(subBadUtf8Send.stderr) as {
                readonly data: { readonly code: string };
              }
            ).data.code,
            "INVALID_ARGUMENT",
          );

          // 7. STAR_MANAGED=1 / "true" + --output text still rejects prior to parsing or reading stdin.
          let managedStdinRead = false;
          const managedStdinSpy: AsyncIterable<string> = {
            [Symbol.asyncIterator]() {
              managedStdinRead = true;
              return {
                async next() {
                  return {
                    value: "managed_secret_prompt",
                    done: false as const,
                  };
                },
              };
            },
          };
          for (const managedArgs of [
            [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
            ],
            ["send", sessionId, "--prompt-stdin", "--output", "text"],
          ]) {
            const managedRes = await runSourceCliCommand({
              args: managedArgs,
              cwd: envCtx.repoDir,
              env: { ...coldEnv, STAR_MANAGED: "true" },
              stdin: managedStdinSpy,
            });
            assert.equal(managedRes.exitCode, 1);
            assert.equal(managedRes.stdout, "");
            assert.equal(managedStdinRead, false);
            const managedErr = JSON.parse(managedRes.stderr) as {
              readonly schemaVersion: string;
              readonly outputMode: string;
              readonly variant: string;
              readonly data: { readonly code: string };
            };
            assert.equal(managedErr.schemaVersion, "3");
            assert.equal(managedErr.outputMode, "structured");
            assert.equal(managedErr.variant, "managedForbidden");
            assert.equal(managedErr.data.code, "MANAGED_RECURSION_FORBIDDEN");
          }

          // Verify zero daemon/turn side effects occurred across all rejected cases.
          assert.equal(existsSync(coldStateDir), false);
          assert.equal(existsSync(turnExecLogPath), false);
          const sesStatus = await runSourceCliCommand({
            args: ["status", sessionId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(sesStatus.exitCode, 0, sesStatus.stderr);
          assert.equal(
            parseStructuredData<{
              readonly session: { readonly turnCount: number };
            }>(sesStatus.stdout).data.session.turnCount,
            0,
          );
        } finally {
          rmSync(coldSockDir, { recursive: true, force: true });
        }

        const closeRes = await runSourceCliCommand({
          args: ["close", sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeRes.exitCode, 0, closeRes.stderr);
      });
    },
  );

  void it(
    "preserves --request-id idempotency across --prompt and --prompt-stdin switches and rejects character or trailing-newline mutations",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const turnExecLogPath = path.join(envCtx.rootDir, "idemp-exec.jsonl");
        const invokePromptWithNl =
          "line-one\nline-two 'quoted' \"here\"\ntrailing\n";
        const invokePromptWithoutNl =
          "line-one\nline-two 'quoted' \"here\"\ntrailing";
        const invokePromptEditedChar =
          "line-one\nline-two 'quoted' \"here\"\ntrailing!\n";
        const sendPromptWithNl = "send-alpha\nsend-beta\n";
        const sendPromptWithoutNl = "send-alpha\nsend-beta";
        const sendPromptExtraNl = "send-alpha\nsend-beta\n\n";
        const sendPromptTwo = "send-gamma\ndelta\n";

        envCtx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          turnExecLogPath,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: invokePromptWithNl,
              resultText: "invoke-idemp-ok",
            },
            {
              matchPrompt: sendPromptWithNl,
              resultText: "send-idemp-ok",
            },
            {
              matchPrompt: sendPromptTwo,
              resultText: "send-two-ok",
            },
          ],
        });

        // 1. invoke: `-p` -> `--prompt-stdin` replay (foreground & --detach), conflict on stripped trailing newline or edited char.
        const inv1 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            invokePromptWithNl,
            "--request-id",
            "req-idemp-invoke-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(inv1.exitCode, 0, inv1.stderr);
        const inv1Data = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly reused: boolean;
          readonly idempotentReplay: boolean;
        }>(inv1.stdout).data;
        assert.equal(inv1Data.reused, false);
        assert.equal(inv1Data.idempotentReplay, false);

        for (const extraFlags of [[], ["--detach"]] as const) {
          const replayViaStdin = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
              "--request-id",
              "req-idemp-invoke-1",
              ...extraFlags,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: invokePromptWithNl,
          });
          assert.equal(replayViaStdin.exitCode, 0, replayViaStdin.stderr);
          const replayData = parseStructuredData<{
            readonly sessionId: string;
            readonly turnId: string;
            readonly reused: boolean;
            readonly idempotentReplay: boolean;
          }>(replayViaStdin.stdout).data;
          assert.equal(replayData.sessionId, inv1Data.sessionId);
          assert.equal(replayData.turnId, inv1Data.turnId);
          assert.equal(replayData.reused, true);
          assert.equal(replayData.idempotentReplay, true);
        }

        for (const mutatedPrompt of [
          invokePromptWithoutNl,
          invokePromptEditedChar,
        ]) {
          const conflictInvoke = await runSourceCliCommand({
            args: [
              "invoke",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--prompt-stdin",
              "--request-id",
              "req-idemp-invoke-1",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
            stdin: mutatedPrompt,
          });
          assert.equal(conflictInvoke.exitCode, 1);
          const conflictBody = JSON.parse(conflictInvoke.stderr) as {
            readonly variant: string;
            readonly data: {
              readonly code: string;
              readonly sessionId?: string;
              readonly turnId?: string;
            };
          };
          assert.equal(conflictBody.variant, "conflict");
          assert.equal(conflictBody.data.code, "IDEMPOTENCY_CONFLICT");
          assert.equal(conflictBody.data.sessionId, inv1Data.sessionId);
          assert.equal(conflictBody.data.turnId, inv1Data.turnId);
        }

        // 2. invoke reverse direction: `--prompt-stdin` -> `--prompt`.
        const inv2 = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--prompt-stdin",
            "--request-id",
            "req-idemp-invoke-2",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: invokePromptWithNl,
        });
        assert.equal(inv2.exitCode, 0, inv2.stderr);
        const inv2Data = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly reused: boolean;
        }>(inv2.stdout).data;
        assert.equal(inv2Data.reused, false);
        assert.notEqual(inv2Data.sessionId, inv1Data.sessionId);

        const replayInv2ViaFlag = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--prompt",
            invokePromptWithNl,
            "--request-id",
            "req-idemp-invoke-2",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(replayInv2ViaFlag.exitCode, 0, replayInv2ViaFlag.stderr);
        const replayInv2Data = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly reused: boolean;
          readonly idempotentReplay: boolean;
        }>(replayInv2ViaFlag.stdout).data;
        assert.equal(replayInv2Data.sessionId, inv2Data.sessionId);
        assert.equal(replayInv2Data.turnId, inv2Data.turnId);
        assert.equal(replayInv2Data.reused, true);
        assert.equal(replayInv2Data.idempotentReplay, true);

        // 3. send on existing session: `--prompt-stdin` -> `--prompt` replay, and conflict on newline mutation.
        const send1 = await runSourceCliCommand({
          args: [
            "send",
            inv1Data.sessionId,
            "--prompt-stdin",
            "--request-id",
            "req-idemp-send-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: sendPromptWithNl,
        });
        assert.equal(send1.exitCode, 0, send1.stderr);
        const send1Data = parseStructuredData<{
          readonly sessionId: string;
          readonly turnId: string;
          readonly reused: boolean;
        }>(send1.stdout).data;
        assert.equal(send1Data.reused, false);

        for (const extraFlags of [[], ["--detach"]] as const) {
          const replaySendViaFlag = await runSourceCliCommand({
            args: [
              "send",
              inv1Data.sessionId,
              "--prompt",
              sendPromptWithNl,
              "--request-id",
              "req-idemp-send-1",
              ...extraFlags,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(replaySendViaFlag.exitCode, 0, replaySendViaFlag.stderr);
          const replayData = parseStructuredData<{
            readonly sessionId: string;
            readonly turnId: string;
            readonly reused: boolean;
            readonly idempotentReplay: boolean;
          }>(replaySendViaFlag.stdout).data;
          assert.equal(replayData.sessionId, inv1Data.sessionId);
          assert.equal(replayData.turnId, send1Data.turnId);
          assert.equal(replayData.reused, true);
          assert.equal(replayData.idempotentReplay, true);
        }

        const conflictSendFlag = await runSourceCliCommand({
          args: [
            "send",
            inv1Data.sessionId,
            "-p",
            sendPromptWithoutNl,
            "--request-id",
            "req-idemp-send-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(conflictSendFlag.exitCode, 1);
        assert.equal(
          (
            JSON.parse(conflictSendFlag.stderr) as {
              readonly variant: string;
              readonly data: { readonly code: string };
            }
          ).data.code,
          "IDEMPOTENCY_CONFLICT",
        );

        const conflictSendExtraNl = await runSourceCliCommand({
          args: [
            "send",
            inv1Data.sessionId,
            "--prompt-stdin",
            "--request-id",
            "req-idemp-send-1",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: sendPromptExtraNl,
        });
        assert.equal(conflictSendExtraNl.exitCode, 1);
        assert.equal(
          (
            JSON.parse(conflictSendExtraNl.stderr) as {
              readonly data: { readonly code: string };
            }
          ).data.code,
          "IDEMPOTENCY_CONFLICT",
        );

        // 4. send reverse direction: `-p` -> `--prompt-stdin`.
        const send2 = await runSourceCliCommand({
          args: [
            "send",
            inv1Data.sessionId,
            "-p",
            sendPromptTwo,
            "--request-id",
            "req-idemp-send-2",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(send2.exitCode, 0, send2.stderr);
        const send2Data = parseStructuredData<{
          readonly turnId: string;
          readonly reused: boolean;
        }>(send2.stdout).data;
        assert.equal(send2Data.reused, false);

        const replaySend2Stdin = await runSourceCliCommand({
          args: [
            "send",
            inv1Data.sessionId,
            "--prompt-stdin",
            "--request-id",
            "req-idemp-send-2",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: sendPromptTwo,
        });
        assert.equal(replaySend2Stdin.exitCode, 0, replaySend2Stdin.stderr);
        const replaySend2Data = parseStructuredData<{
          readonly turnId: string;
          readonly reused: boolean;
          readonly idempotentReplay: boolean;
        }>(replaySend2Stdin.stdout).data;
        assert.equal(replaySend2Data.turnId, send2Data.turnId);
        assert.equal(replaySend2Data.reused, true);
        assert.equal(replaySend2Data.idempotentReplay, true);

        // Confirm exactly 4 turn executions happened (no duplicate dispatches on any replay or conflict).
        const execPrompts = readFileSync(turnExecLogPath, "utf8")
          .trim()
          .split("\n")
          .map(
            (line) => (JSON.parse(line) as { readonly prompt: string }).prompt,
          );
        assert.deepStrictEqual(execPrompts, [
          invokePromptWithNl,
          invokePromptWithNl,
          sendPromptWithNl,
          sendPromptTwo,
        ]);

        for (const sid of [inv1Data.sessionId, inv2Data.sessionId]) {
          const closeRes = await runSourceCliCommand({
            args: ["close", sid],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closeRes.exitCode, 0, closeRes.stderr);
        }
      });
    },
  );
});
