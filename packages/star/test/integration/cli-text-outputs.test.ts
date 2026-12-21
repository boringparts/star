import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function extractNextCursorLine(textOutput: string): string {
  const match = /^NextCursor: (\S+)$/mu.exec(textOutput);
  assert.ok(match, `Expected NextCursor line in output:\n${textOutput}`);
  return match[1]!;
}

function assertStructuredAndTextNextParity(
  structuredStderr: string,
  textStderr: string,
  expectedPattern: RegExp,
  label: string,
): string {
  const parsed = JSON.parse(structuredStderr) as {
    readonly data: {
      readonly code?: string;
      readonly recommendedAction?: string;
    };
  };
  assert.equal(
    typeof parsed.data.recommendedAction,
    "string",
    `${label}: expected structured data.recommendedAction in ${structuredStderr}`,
  );
  const action = parsed.data.recommendedAction!;
  assert.ok(
    action.length > 0,
    `${label}: expected non-empty recommendedAction`,
  );
  assert.match(action, expectedPattern, `${label}: unexpected action`);
  assert.ok(
    textStderr.includes(`Next: ${action}`),
    `${label}: expected text stderr to include 'Next: ${action}', got:\n${textStderr}`,
  );
  return action;
}

void describe("star CLI --output text behavior and structured parity", () => {
  void it(
    "emits single-source recommendedAction matching Next: for business errors while keeping usage and STAR_MANAGED errors structured",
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
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
            {
              model: "acme/no-effort-model",
              provider: "acme",
              supportedEfforts: [],
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "fail-unrec",
              failTurn: {
                message: "simulated crash",
                nativeContextRecoverable: false,
              },
            },
          ],
        });

        // 1. Config missing (`setup --apply` with no config.json) -> matching recommendedAction and Next:.
        const missingCfgStruct = await runSourceCliCommand({
          args: ["setup", "--apply"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const missingCfgRes = await runSourceCliCommand({
          args: ["setup", "--apply", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingCfgStruct.exitCode, 1);
        assert.equal(missingCfgRes.exitCode, 1);
        assert.equal(missingCfgRes.stdout, "");
        assert.match(missingCfgRes.stderr, /NODE_CONFIG_MISSING/u);
        assertStructuredAndTextNextParity(
          missingCfgStruct.stderr,
          missingCfgRes.stderr,
          /star setup/u,
          "NODE_CONFIG_MISSING",
        );

        // 2. Target unavailable (`HARNESS_NOT_FOUND`, `MODEL_NOT_FOUND`, `EFFORT_UNSUPPORTED`)
        // (runs before INCOMPLETE_HUB_ENV_PAIR so the daemon starts cleanly in local_only mode).
        const badHarnessStruct = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "no-such-harness",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const badHarnessRes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "no-such-harness",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badHarnessStruct.exitCode, 1);
        assert.equal(badHarnessRes.exitCode, 1);
        assert.match(badHarnessRes.stderr, /HARNESS_NOT_FOUND/u);
        assertStructuredAndTextNextParity(
          badHarnessStruct.stderr,
          badHarnessRes.stderr,
          /star doctor.*star models/u,
          "HARNESS_NOT_FOUND",
        );

        const badModelStruct = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/no-such-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const badModelRes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/no-such-model",
            "--workspace",
            "inherit",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badModelStruct.exitCode, 1);
        assert.equal(badModelRes.exitCode, 1);
        assert.match(badModelRes.stderr, /MODEL_NOT_FOUND/u);
        assertStructuredAndTextNextParity(
          badModelStruct.stderr,
          badModelRes.stderr,
          /star models/u,
          "MODEL_NOT_FOUND",
        );

        const badEffortStruct = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--effort",
            "xhigh",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const badEffortRes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--effort",
            "xhigh",
            "--workspace",
            "inherit",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badEffortStruct.exitCode, 1);
        assert.equal(badEffortRes.exitCode, 1);
        assert.match(badEffortRes.stderr, /EFFORT_UNSUPPORTED/u);
        assertStructuredAndTextNextParity(
          badEffortStruct.stderr,
          badEffortRes.stderr,
          /star models|--effort/u,
          "EFFORT_UNSUPPORTED",
        );

        // 3. Config conflict (`INCOMPLETE_HUB_ENV_PAIR`) -> matching recommendedAction and Next:.
        const incompleteEnvStruct = await runSourceCliCommand({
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
          env: {
            ...envCtx.env,
            STAR_HUB_INGEST_URL: "http://127.0.0.1:4310",
          },
        });
        const incompleteEnvRes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: {
            ...envCtx.env,
            STAR_HUB_INGEST_URL: "http://127.0.0.1:4310",
          },
        });
        assert.equal(incompleteEnvStruct.exitCode, 1);
        assert.equal(incompleteEnvRes.exitCode, 1);
        assert.match(incompleteEnvRes.stderr, /INCOMPLETE_HUB_ENV_PAIR/u);
        assertStructuredAndTextNextParity(
          incompleteEnvStruct.stderr,
          incompleteEnvRes.stderr,
          /STAR_HUB_INGEST_TOKEN/u,
          "INCOMPLETE_HUB_ENV_PAIR",
        );

        // 4. Unrecoverable session (`CONTEXT_UNRECOVERABLE`) -> matching recommendedAction and Next:.
        const failedInv = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "fail-unrec",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(failedInv.exitCode, 1);
        const failedInvParsed = JSON.parse(failedInv.stderr) as {
          readonly data: {
            readonly sessionId: string;
            readonly recommendedAction?: string;
          };
        };
        const failedSid = failedInvParsed.data.sessionId;
        assert.match(
          failedInvParsed.data.recommendedAction ?? "",
          /star status/u,
        );

        const unrecSendStruct = await runSourceCliCommand({
          args: ["send", failedSid, "-p", "retry"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const unrecSendText = await runSourceCliCommand({
          args: ["send", failedSid, "-p", "retry", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(unrecSendStruct.exitCode, 1);
        assert.equal(unrecSendText.exitCode, 1);
        assert.match(unrecSendText.stderr, /CONTEXT_UNRECOVERABLE/u);
        assertStructuredAndTextNextParity(
          unrecSendStruct.stderr,
          unrecSendText.stderr,
          /(?:star status|new session)/u,
          "CONTEXT_UNRECOVERABLE",
        );

        // 5. Invalid cursor (`INVALID_CURSOR`) -> matching recommendedAction and Next:.
        const badCursorStruct = await runSourceCliCommand({
          args: ["turns", failedSid, "--cursor", "not-a-valid-cursor"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const badCursorText = await runSourceCliCommand({
          args: [
            "turns",
            failedSid,
            "--cursor",
            "not-a-valid-cursor",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badCursorStruct.exitCode, 1);
        assert.equal(badCursorText.exitCode, 1);
        assert.match(badCursorText.stderr, /INVALID_CURSOR/u);
        assertStructuredAndTextNextParity(
          badCursorStruct.stderr,
          badCursorText.stderr,
          /--cursor/u,
          "INVALID_CURSOR",
        );

        // 6. Export conflict (`EXPORT_DESTINATION_EXISTS`) -> matching recommendedAction and Next:.
        const exportOut = path.join(envCtx.rootDir, "existing-export");
        mkdirSync(exportOut, { recursive: true });
        writeFileSync(path.join(exportOut, "transcript.jsonl"), "", "utf8");
        const exportConflictStruct = await runSourceCliCommand({
          args: ["export", "--session", failedSid, "--out", exportOut],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const exportConflictText = await runSourceCliCommand({
          args: [
            "export",
            "--session",
            failedSid,
            "--out",
            exportOut,
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(exportConflictStruct.exitCode, 1);
        assert.equal(exportConflictText.exitCode, 1);
        assert.match(exportConflictText.stderr, /EXPORT_DESTINATION_EXISTS/u);
        assertStructuredAndTextNextParity(
          exportConflictStruct.stderr,
          exportConflictText.stderr,
          /--out/u,
          "EXPORT_DESTINATION_EXISTS",
        );

        // 7. Not found (`status`) -> matching recommendedAction and Next:.
        const notFoundStatusStruct = await runSourceCliCommand({
          args: ["status", "ses_missing_999"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const notFoundStatusText = await runSourceCliCommand({
          args: ["status", "ses_missing_999", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(notFoundStatusStruct.exitCode, 1);
        assert.equal(notFoundStatusText.exitCode, 1);
        assert.match(notFoundStatusText.stderr, /ses_missing_999/u);
        assertStructuredAndTextNextParity(
          notFoundStatusStruct.stderr,
          notFoundStatusText.stderr,
          /star list/u,
          "status notFound",
        );

        // 8. Usage failure under `--output text` stays v3 JSON exit 2; `STAR_MANAGED=1` stays structured v3 JSON exit 1 with guidance.
        const usageUnderText = await runSourceCliCommand({
          args: ["turns", failedSid, "--limit", "0", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(usageUnderText.exitCode, 2);
        assert.partialDeepStrictEqual(JSON.parse(usageUnderText.stderr), {
          schemaVersion: "3",
          kind: "usageFailure",
        });

        for (const args of [
          ["--help"],
          ["status", failedSid, "--output", "text"],
        ] as const) {
          const managedRes = await runSourceCliCommand({
            args: [...args],
            cwd: envCtx.repoDir,
            env: { ...envCtx.env, STAR_MANAGED: "1" },
          });
          assert.equal(managedRes.exitCode, 1);
          const managedJson = JSON.parse(managedRes.stderr) as {
            readonly schemaVersion: string;
            readonly outputMode: string;
            readonly kind: string;
            readonly variant: string;
            readonly data: {
              readonly code: string;
              readonly recommendedAction?: string;
            };
          };
          assert.partialDeepStrictEqual(managedJson, {
            schemaVersion: "3",
            outputMode: "structured",
            kind: "failure",
            variant: "managedForbidden",
          });
          assert.equal(managedJson.data.code, "MANAGED_RECURSION_FORBIDDEN");
          assert.match(
            managedJson.data.recommendedAction ?? "",
            /star tickets.*--allow-nested-dispatch/iu,
          );
        }

        // 9. Closed session (`SESSION_CLOSED`) -> matching recommendedAction and Next:.
        const closeRes = await runSourceCliCommand({
          args: ["close", failedSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeRes.exitCode, 0);

        const closedSendStruct = await runSourceCliCommand({
          args: ["send", failedSid, "-p", "after-close"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const closedSendText = await runSourceCliCommand({
          args: ["send", failedSid, "-p", "after-close", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closedSendStruct.exitCode, 1);
        assert.equal(closedSendText.exitCode, 1);
        assert.match(closedSendText.stderr, /SESSION_CLOSED/u);
        assertStructuredAndTextNextParity(
          closedSendStruct.stderr,
          closedSendText.stderr,
          new RegExp(`star status ${failedSid}`, "u"),
          "SESSION_CLOSED",
        );
      });
    },
  );

  void it(
    "emits matching recommendedAction and Next: for HARNESS_AUTH_FAILED",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(
        t,
        {
          fakeConfig: {
            harnessVersion: "0.8.8",
            authenticated: false,
            models: [],
          },
        },
        async (envCtx) => {
          const authStruct = await runSourceCliCommand({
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
          const authText = await runSourceCliCommand({
            args: [
              "create",
              "--harness",
              "mcode",
              "--model",
              "acme/shared-model",
              "--workspace",
              "inherit",
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(authStruct.exitCode, 1);
          assert.equal(authText.exitCode, 1);
          assert.match(authText.stderr, /HARNESS_AUTH_FAILED/u);
          assertStructuredAndTextNextParity(
            authStruct.stderr,
            authText.stderr,
            /authenticate|login/iu,
            "HARNESS_AUTH_FAILED",
          );
        },
      );
    },
  );

  void it(
    "renders status follow-up readiness, requested/observed effort without catalog leakage, wait states, and NextCursor pagination in --output text",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const gateStartedFile = path.join(envCtx.rootDir, "gate.started");
        const gateReleaseFile = path.join(envCtx.rootDir, "gate.release");
        const hangStartedFile = path.join(envCtx.rootDir, "hang.started");

        envCtx.writeFakeConfig({
          harnessVersion: "0.9.1",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low", "high"],
              defaultEffort: "low",
              enabled: true,
            },
            {
              model: "acme/no-effort-model",
              provider: "acme",
              supportedEfforts: [],
              enabled: true,
            },
          ],
          turns: [
            {
              matchPrompt: "turn-ok-no-effort",
              observedTarget: {
                provider: "acme",
                model: "acme/fallback-model",
              },
              usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
              updates: [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_page_1",
                  title: "tool_one",
                  kind: "execute",
                  status: "completed",
                  rawInput: { a: 1 },
                  rawOutput: "ok-1",
                },
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "tc_page_2",
                  title: "tool_two",
                  kind: "execute",
                  status: "completed",
                  rawInput: { a: 2 },
                  rawOutput: "ok-2",
                },
              ],
              resultText: "ok-without-effort",
            },
            {
              matchPrompt: "turn-second",
              observedTarget: {
                provider: "acme",
                model: "acme/shared-model",
                effort: "high",
              },
              usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 },
              resultText: "second-done",
            },
            {
              matchPrompt: "turn-fail-unrec",
              failTurn: {
                message: "fatal context loss",
                nativeContextRecoverable: false,
              },
            },
            {
              matchPrompt: "turn-hang",
              hangUntilInterrupt: true,
              turnStartedFile: hangStartedFile,
            },
            {
              matchPrompt: "turn-gate",
              turnStartedFile: gateStartedFile,
              waitForFileBeforeTurnComplete: gateReleaseFile,
              keepAliveOnStdinEof: true,
              exitOnTurnFinishWhenStdinClosed: true,
              resultText: "gated-complete",
            },
            {
              matchPrompt: "turn-crash",
              crashMidTurn: true,
            },
          ],
        });

        // 1. Unstarted session (`turnCount === 0`): distinguishes ready_for_first_turn from unrecoverable,
        // displays harness_default selection and marks observed target/effort unobserved (never leaks defaultEffort "low").
        const createUnstarted = await runSourceCliCommand({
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
        assert.equal(createUnstarted.exitCode, 0, createUnstarted.stderr);
        const unstartedSid = (
          JSON.parse(createUnstarted.stdout) as {
            readonly data: { readonly sessionId: string };
          }
        ).data.sessionId;

        const statusUnstartedText = await runSourceCliCommand({
          args: ["status", unstartedSid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(
          statusUnstartedText.exitCode,
          0,
          statusUnstartedText.stderr,
        );
        assert.match(statusUnstartedText.stdout, /open=true/u);
        assert.match(statusUnstartedText.stdout, /lifecycle=open/u);
        assert.match(statusUnstartedText.stdout, /turns=0/u);
        assert.match(statusUnstartedText.stdout, /ready_for_first_turn/u);
        assert.equal(
          /\bunrecoverable\b/u.test(statusUnstartedText.stdout),
          false,
          `Unstarted session must not look unrecoverable:\n${statusUnstartedText.stdout}`,
        );
        assert.match(
          statusUnstartedText.stdout,
          /RequestedTarget:.*mcode\/acme\/shared-model.*harness_default/u,
        );
        assert.match(
          statusUnstartedText.stdout,
          /ObservedTarget:.*unobserved/u,
        );
        assert.equal(
          statusUnstartedText.stdout.includes("effort=low"),
          false,
          "Catalog defaultEffort must not be reported as observed effort",
        );

        // 2a. Explicit effort (`--effort high`) -> RequestedTarget displays effort=high (explicit) and divergence warning.
        const createDiv = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--effort",
            "high",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(createDiv.exitCode, 0, createDiv.stderr);
        const divSid = (
          JSON.parse(createDiv.stdout) as {
            readonly data: { readonly sessionId: string };
          }
        ).data.sessionId;

        const sendDiv1 = await runSourceCliCommand({
          args: ["send", divSid, "-p", "turn-ok-no-effort"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendDiv1.exitCode, 0, sendDiv1.stderr);

        const statusDivText = await runSourceCliCommand({
          args: ["status", divSid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusDivText.exitCode, 0, statusDivText.stderr);
        assert.match(statusDivText.stdout, /open=true/u);
        assert.match(statusDivText.stdout, /activeTurn=none/u);
        assert.match(statusDivText.stdout, /\brecoverable\b/u);
        assert.match(statusDivText.stdout, /nativeContextRecoverable=true/u);
        assert.match(
          statusDivText.stdout,
          /RequestedTarget:.*mcode\/acme\/shared-model.*effort=high.*explicit/u,
        );
        assert.match(
          statusDivText.stdout,
          /ObservedTarget:.*model=acme\/fallback-model/u,
        );
        assert.match(statusDivText.stdout, /WARNING: Target diverged/u);

        // 2b. Unobserved effort after turn completes (model without thought_level config option):
        // ObservedTarget omits effort -> text prints effort=unobserved (never substitutes a catalog default).
        const noEffortCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/no-effort-model",
            "--workspace",
            "inherit",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(noEffortCreate.exitCode, 0, noEffortCreate.stderr);
        const noEffortSid = (
          JSON.parse(noEffortCreate.stdout) as {
            readonly data: { readonly sessionId: string };
          }
        ).data.sessionId;

        const sendNoEffort = await runSourceCliCommand({
          args: ["send", noEffortSid, "-p", "turn-ok-no-effort"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendNoEffort.exitCode, 0, sendNoEffort.stderr);

        const statusNoEffortText = await runSourceCliCommand({
          args: ["status", noEffortSid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusNoEffortText.exitCode, 0, statusNoEffortText.stderr);
        assert.match(
          statusNoEffortText.stdout,
          /RequestedTarget:.*mcode\/acme\/no-effort-model.*harness_default/u,
        );
        assert.match(
          statusNoEffortText.stdout,
          /ObservedTarget:.*model=acme\/fallback-model.*effort=unobserved/u,
        );
        assert.equal(
          statusNoEffortText.stdout.includes("effort=low"),
          false,
          "Unobserved effort must never fall back to catalog defaultEffort",
        );

        // Add second turn so paginated `turns`, `tools`, `ledger`, `transcript`, and `list` all have multiple items/pages.
        const sendDiv2 = await runSourceCliCommand({
          args: ["send", divSid, "-p", "turn-second"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendDiv2.exitCode, 0, sendDiv2.stderr);

        // 3. Pagination parity (`NextCursor: <cursor>`) for `list`, `turns`, `tools`, `ledger`, `transcript`.
        for (const cmdArgs of [
          ["list", "--all", "--limit", "1"],
          ["turns", divSid, "--limit", "1"],
          ["tools", divSid, "--limit", "1"],
          ["ledger", divSid, "--limit", "1"],
          ["transcript", divSid, "--limit", "1"],
        ]) {
          const jsonPage = await runSourceCliCommand({
            args: cmdArgs,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(jsonPage.exitCode, 0, jsonPage.stderr);
          const expectedCursor = (
            JSON.parse(jsonPage.stdout) as {
              readonly data: { readonly nextCursor?: string };
            }
          ).data.nextCursor;
          assert.ok(
            expectedCursor,
            `Expected nextCursor in ${cmdArgs.join(" ")}`,
          );

          const textPage = await runSourceCliCommand({
            args: [...cmdArgs, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(textPage.exitCode, 0, textPage.stderr);
          const actualTextCursor = extractNextCursorLine(textPage.stdout);
          assert.equal(actualTextCursor, expectedCursor);
        }

        // 4. Failed unrecoverable session (`turnCount > 0 && !nativeContextRecoverable`).
        const invUnrec = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "turn-fail-unrec",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invUnrec.exitCode, 1);
        const unrecParsed = JSON.parse(invUnrec.stderr) as {
          readonly data: {
            readonly sessionId: string;
            readonly turnId: string;
          };
        };

        const statusUnrecText = await runSourceCliCommand({
          args: ["status", unrecParsed.data.sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusUnrecText.exitCode, 0, statusUnrecText.stderr);
        assert.match(statusUnrecText.stdout, /open=true/u);
        assert.match(statusUnrecText.stdout, /turns=1/u);
        assert.match(statusUnrecText.stdout, /\bunrecoverable\b/u);
        assert.match(statusUnrecText.stdout, /nativeContextRecoverable=false/u);
        assert.equal(
          statusUnrecText.stdout.includes("ready_for_first_turn"),
          false,
        );

        // 5. Interrupted & crashed (`lost`) turns + gated active turn (`blocked_active_turn`, `timedOut`, `blockedByUnknown`).
        const hangInv = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "turn-hang",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(hangInv.exitCode, 0, hangInv.stderr);
        const hangData = (
          JSON.parse(hangInv.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
            };
          }
        ).data;
        const hangDeadline = Date.now() + 5000;
        while (!existsSync(hangStartedFile) && Date.now() < hangDeadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(existsSync(hangStartedFile));
        const intRes = await runSourceCliCommand({
          args: ["interrupt", hangData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(intRes.exitCode, 0, intRes.stderr);

        const crashInv = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "turn-crash",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(crashInv.exitCode, 0, crashInv.stderr);
        const crashData = (
          JSON.parse(crashInv.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
            };
          }
        ).data;

        const waitSettledMixed = await runSourceCliCommand({
          args: [
            "wait",
            unrecParsed.data.turnId,
            hangData.turnId,
            crashData.turnId,
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitSettledMixed.exitCode, 0, waitSettledMixed.stderr);
        assert.match(waitSettledMixed.stdout, /satisfied=true/u);
        assert.match(waitSettledMixed.stdout, /failed/u);
        assert.match(waitSettledMixed.stdout, /interrupted/u);
        assert.match(waitSettledMixed.stdout, /lost/u);
        assert.match(waitSettledMixed.stdout, /fatal context loss/u);

        const gateInv = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "turn-gate",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(gateInv.exitCode, 0, gateInv.stderr);
        const gateData = (
          JSON.parse(gateInv.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
            };
          }
        ).data;
        const gateDeadline = Date.now() + 5000;
        while (!existsSync(gateStartedFile) && Date.now() < gateDeadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        assert.ok(existsSync(gateStartedFile));

        const statusActiveText = await runSourceCliCommand({
          args: ["status", gateData.sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusActiveText.exitCode, 0, statusActiveText.stderr);
        assert.match(statusActiveText.stdout, /blocked_active_turn/u);
        assert.match(statusActiveText.stdout, /activeTurn=running/u);

        const waitTimeoutJson = await runSourceCliCommand({
          args: ["wait", gateData.turnId, "--timeout-ms", "120"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitTimeoutJson.exitCode, 1);
        const waitTimeoutErr = JSON.parse(waitTimeoutJson.stderr) as {
          readonly variant: string;
          readonly data: {
            readonly recommendedAction?: string;
          };
        };
        assert.equal(waitTimeoutErr.variant, "unsettled");
        assert.equal(
          typeof waitTimeoutErr.data.recommendedAction,
          "string",
          "wait timeout JSON must include recommendedAction",
        );

        const waitTimeoutText = await runSourceCliCommand({
          args: [
            "wait",
            gateData.turnId,
            "--timeout-ms",
            "120",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitTimeoutText.exitCode, 1);
        assert.match(waitTimeoutText.stderr, /satisfied=false/u);
        assert.match(waitTimeoutText.stderr, /timedOut=true/u);
        assert.match(
          waitTimeoutText.stderr,
          new RegExp(`PendingTurns:.*${gateData.turnId}`, "u"),
        );
        assert.ok(
          waitTimeoutText.stderr.includes(
            `Next: ${waitTimeoutErr.data.recommendedAction}`,
          ),
          `expected wait timeout text Next: to match JSON recommendedAction (${String(waitTimeoutErr.data.recommendedAction)}), got:\n${waitTimeoutText.stderr}`,
        );

        await envCtx.killDaemonForcefully();
        const waitBlockedUnknownJson = await runSourceCliCommand({
          args: ["wait", gateData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitBlockedUnknownJson.exitCode, 1);
        const waitBlockedUnknownErr = JSON.parse(
          waitBlockedUnknownJson.stderr,
        ) as {
          readonly variant: string;
          readonly data: {
            readonly recommendedAction?: string;
          };
        };
        assert.equal(waitBlockedUnknownErr.variant, "unsettled");
        assert.equal(
          typeof waitBlockedUnknownErr.data.recommendedAction,
          "string",
          "wait blockedByUnknown JSON must include recommendedAction",
        );
        assert.doesNotMatch(
          waitBlockedUnknownErr.data.recommendedAction ?? "",
          /single-session worker/iu,
        );
        assert.match(
          waitBlockedUnknownErr.data.recommendedAction ?? "",
          /exclusive worker/iu,
        );

        const waitBlockedUnknownText = await runSourceCliCommand({
          args: ["wait", gateData.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitBlockedUnknownText.exitCode, 1);
        assert.match(waitBlockedUnknownText.stderr, /satisfied=false/u);
        assert.match(waitBlockedUnknownText.stderr, /blockedByUnknown=true/u);
        assert.match(
          waitBlockedUnknownText.stderr,
          new RegExp(`UnknownTurns:.*${gateData.turnId}`, "u"),
        );
        assert.match(waitBlockedUnknownText.stderr, /UnverifiedTargets:/u);
        assert.ok(
          waitBlockedUnknownText.stderr.includes(
            `Next: ${waitBlockedUnknownErr.data.recommendedAction}`,
          ),
          `expected wait blockedByUnknown text Next: to match JSON recommendedAction (${String(waitBlockedUnknownErr.data.recommendedAction)}), got:\n${waitBlockedUnknownText.stderr}`,
        );

        // Release gate & close sessions cleanly so zero workers remain.
        writeFileSync(gateReleaseFile, "go", "utf8");
        const pollDeadline = Date.now() + 5000;
        while (Date.now() < pollDeadline) {
          const st = await runSourceCliCommand({
            args: ["status", gateData.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          if (st.exitCode === 0) {
            const parsed = JSON.parse(st.stdout) as {
              readonly data: { readonly turn: { readonly status: string } };
            };
            if (parsed.data.turn.status !== "unknown") {
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 50));
        }

        // Closed session check.
        const closeDiv = await runSourceCliCommand({
          args: ["close", divSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeDiv.exitCode, 0, closeDiv.stderr);
        const closedStatusText = await runSourceCliCommand({
          args: ["status", divSid, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closedStatusText.exitCode, 0, closedStatusText.stderr);
        assert.match(closedStatusText.stdout, /open=false/u);
        assert.match(closedStatusText.stdout, /lifecycle=closed/u);

        for (const sid of [
          unstartedSid,
          noEffortSid,
          unrecParsed.data.sessionId,
          hangData.sessionId,
          crashData.sessionId,
          gateData.sessionId,
        ]) {
          const c = await runSourceCliCommand({
            args: ["close", sid, "--force"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(c.exitCode, 0, `Failed closing ${sid}: ${c.stderr}`);
        }
      });
    },
  );

  void it(
    "slims star doctor and star quota text while deduplicating identical quota windows and highlighting probe_failed historical fallbacks",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, { installAgy: true }, async (envCtx) => {
        envCtx.writeFakeConfig({
          harnessVersion: "0.9.5",
          authenticated: true,
          quotaWindows: [
            {
              scope: "pool",
              pool: "gemini",
              windowKey: "flash",
              remainingPercent: 80,
              resetsAt: "2026-12-17T00:00:00.000Z",
            },
          ],
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
        });

        // Start daemon passively via list without probing harnesses so doctor --no-refresh reports `unknown`.
        const startViaList = await runSourceCliCommand({
          args: ["list"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(startViaList.exitCode, 0, startViaList.stderr);

        const coldDocJson = await runSourceCliCommand({
          args: ["doctor", "--no-refresh"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldDocJson.exitCode, 0, coldDocJson.stderr);
        const coldDocData = (
          JSON.parse(coldDocJson.stdout) as {
            readonly data: {
              readonly overallStatus: string;
              readonly ok: boolean;
              readonly daemonRunning: boolean;
              readonly snapshotStatus: string;
              readonly observedCwd?: string;
              readonly nodeReportedCwd?: string;
            };
          }
        ).data;

        const coldDocText = await runSourceCliCommand({
          args: ["doctor", "--no-refresh", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(coldDocText.exitCode, 0, coldDocText.stderr);
        const firstColdDocLine = coldDocText.stdout.trim().split("\n")[0] ?? "";
        assert.match(
          firstColdDocLine,
          new RegExp(`overallStatus=${coldDocData.overallStatus}`, "u"),
        );
        assert.match(firstColdDocLine, /overallStatus=unknown/u);
        assert.match(
          firstColdDocLine,
          new RegExp(`ok=${String(coldDocData.ok)}`, "u"),
        );
        assert.match(
          firstColdDocLine,
          new RegExp(`daemonRunning=${String(coldDocData.daemonRunning)}`, "u"),
        );
        assert.match(
          firstColdDocLine,
          new RegExp(`snapshotStatus=${coldDocData.snapshotStatus}`, "u"),
        );
        // No duplicate snapshotStatus key on subsequent lines.
        assert.equal(
          coldDocText.stdout.split("snapshotStatus=").length - 1,
          1,
          `Duplicate snapshotStatus key found in doctor output:\n${coldDocText.stdout}`,
        );
        if (
          coldDocData.nodeReportedCwd !== undefined &&
          coldDocData.nodeReportedCwd === coldDocData.observedCwd
        ) {
          assert.equal(
            coldDocText.stdout.includes("nodeReportedCwd="),
            false,
            "nodeReportedCwd must be omitted when identical to observedCwd",
          );
        }

        // Live doctor after refresh has snapshotStatus=live on line 1.
        const liveDocText = await runSourceCliCommand({
          args: ["doctor", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(liveDocText.exitCode, 0, liveDocText.stderr);
        const firstLiveLine = liveDocText.stdout.trim().split("\n")[0] ?? "";
        assert.match(firstLiveLine, /snapshotStatus=live/u);
        assert.equal(liveDocText.stdout.split("snapshotStatus=").length - 1, 1);

        // Quota refresh succeeds: structured retains both harnessStates.lastValidWindows and snapshots.windows,
        // while text deduplicates identical windows (prints `window=flash` once).
        const quotaOkJson = await runSourceCliCommand({
          args: ["quota", "--refresh", "--harness", "agy"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(quotaOkJson.exitCode, 0, quotaOkJson.stderr);
        const quotaOkData = (
          JSON.parse(quotaOkJson.stdout) as {
            readonly data: {
              readonly snapshots: readonly {
                readonly snapshotId: string;
                readonly observedAt: string;
                readonly windows: readonly unknown[];
              }[];
              readonly harnessStates: readonly {
                readonly lastValidWindows?: readonly unknown[];
                readonly lastValidObservedAt?: string;
              }[];
            };
          }
        ).data;
        assert.equal(quotaOkData.snapshots.length, 1);
        assert.equal(quotaOkData.harnessStates[0]?.lastValidWindows?.length, 1);

        const quotaOkText = await runSourceCliCommand({
          args: ["quota", "--harness", "agy", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(quotaOkText.exitCode, 0, quotaOkText.stderr);
        assert.equal(
          quotaOkText.stdout.split("window=gemini:flash").length - 1,
          1,
          `Identical quota window must not print twice:\n${quotaOkText.stdout}`,
        );

        // Quota probe fails (`probe_failed`) after a valid snapshot: structured preserves error + lastValidWindows + lastValidObservedAt,
        // while text prominently marks probe_failed, reason, historical source/timestamp, and still renders the fallback window once.
        envCtx.writeFakeConfig({
          harnessVersion: "0.9.5",
          authenticated: true,
          quotaError: {
            message: "429 agy upstream busy",
            exitCode: 1,
          },
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              supportedEfforts: ["low"],
              defaultEffort: "low",
              enabled: true,
            },
          ],
        });

        const quotaFailJson = await runSourceCliCommand({
          args: ["quota", "--refresh", "--harness", "agy"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(quotaFailJson.exitCode, 0, quotaFailJson.stderr);
        const quotaFailData = (
          JSON.parse(quotaFailJson.stdout) as {
            readonly data: {
              readonly harnessStates: readonly {
                readonly lastRefreshOutcome?: string;
                readonly lastRefreshError?: string;
                readonly lastValidObservedAt?: string;
                readonly lastValidWindows?: readonly unknown[];
              }[];
            };
          }
        ).data;
        assert.equal(
          quotaFailData.harnessStates[0]?.lastRefreshOutcome,
          "probe_failed",
        );
        assert.match(
          quotaFailData.harnessStates[0]?.lastRefreshError ?? "",
          /429 agy upstream busy/u,
        );
        assert.ok(quotaFailData.harnessStates[0]?.lastValidObservedAt);
        assert.equal(
          quotaFailData.harnessStates[0]?.lastValidWindows?.length,
          1,
        );

        const quotaFailText = await runSourceCliCommand({
          args: ["quota", "--harness", "agy", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(quotaFailText.exitCode, 0, quotaFailText.stderr);
        assert.match(quotaFailText.stdout, /WARNING:.*probe_failed/u);
        assert.match(quotaFailText.stdout, /429 agy upstream busy/u);
        assert.match(
          quotaFailText.stdout,
          new RegExp(
            quotaFailData.harnessStates[0].lastValidObservedAt.replace(
              /[.*+?^${}()|[\]\\]/gu,
              "\\$&",
            ),
            "u",
          ),
        );
        assert.equal(
          quotaFailText.stdout.split("window=gemini:flash").length - 1,
          1,
          `Historical fallback quota window must print once:\n${quotaFailText.stdout}`,
        );
      });
    },
  );

  void it(
    "documents error layering and --schema discovery in --help and matches real --schema outputs",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const rootHelp = await runSourceCliCommand({
          args: ["--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rootHelp.exitCode, 0, rootHelp.stderr);
        assert.match(rootHelp.stdout, /STAR_MANAGED/u);
        assert.match(rootHelp.stdout, /usageFailure/u);
        assert.match(rootHelp.stdout, /--schema=input/u);
        assert.match(rootHelp.stdout, /--schema=success:structured/u);
        assert.match(rootHelp.stdout, /--schema=failures:structured/u);
        assert.match(rootHelp.stdout, /--schema=records:structured/u);
        assert.match(rootHelp.stdout, /--schema=wire:structured/u);
        assert.equal(rootHelp.stdout.includes("STAR_HUB_URL"), false);
        assert.equal(rootHelp.stdout.includes("--json"), false);

        const logsHelp = await runSourceCliCommand({
          args: ["logs", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsHelp.exitCode, 0, logsHelp.stderr);
        assert.match(logsHelp.stdout, /--schema=records:structured/u);
        assert.match(logsHelp.stdout, /--schema=wire:structured/u);

        const rootDirSchema = await runSourceCliCommand({
          args: ["--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rootDirSchema.exitCode, 0, rootDirSchema.stderr);
        assert.equal(
          (JSON.parse(rootDirSchema.stdout) as { readonly kind: string }).kind,
          "directory",
        );

        const daemonDirSchema = await runSourceCliCommand({
          args: ["daemon", "--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(daemonDirSchema.exitCode, 0, daemonDirSchema.stderr);
        assert.equal(
          (JSON.parse(daemonDirSchema.stdout) as { readonly kind: string })
            .kind,
          "directory",
        );

        const statusSummary = await runSourceCliCommand({
          args: ["status", "--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusSummary.exitCode, 0, statusSummary.stderr);
        assert.equal(
          (JSON.parse(statusSummary.stdout) as { readonly kind: string }).kind,
          "summary",
        );

        for (const sel of [
          "input",
          "success:structured",
          "failures:structured",
        ]) {
          const res = await runSourceCliCommand({
            args: ["status", `--schema=${sel}`],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(res.exitCode, 0, res.stderr);
        }

        const logsSuccess = await runSourceCliCommand({
          args: ["logs", "--schema=success:structured"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsSuccess.exitCode, 0, logsSuccess.stderr);
        assert.equal(
          (
            JSON.parse(logsSuccess.stdout) as {
              readonly success: { readonly kind: string };
            }
          ).success.kind,
          "stream",
        );

        const logsRecords = await runSourceCliCommand({
          args: ["logs", "--schema=records:structured"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsRecords.exitCode, 0, logsRecords.stderr);
        assert.ok(
          (
            JSON.parse(logsRecords.stdout) as {
              readonly records: { readonly milestone?: unknown };
            }
          ).records.milestone,
        );

        const logsWire = await runSourceCliCommand({
          args: ["logs", "--schema=wire:structured"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsWire.exitCode, 0, logsWire.stderr);
        assert.equal(
          (JSON.parse(logsWire.stdout) as { readonly kind: string }).kind,
          "wire",
        );
      });
    },
  );

  void it(
    "omits dead daemon pid and live WorkerProcess lines on star doctor --no-refresh --output text when stopped with persisted_stale snapshot",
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
          turns: [{ matchPrompt: "warm-worker", resultText: "ok" }],
        });

        // Warm-start a session/turn so a pooled worker exists when doctor --refresh writes the snapshot.
        const invoked = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "warm-worker",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invoked.exitCode, 0, invoked.stderr);
        const invokedData = (
          JSON.parse(invoked.stdout) as {
            readonly data: { readonly sessionId: string };
          }
        ).data;

        const liveDoctorJson = await runSourceCliCommand({
          args: ["doctor", "--refresh"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(liveDoctorJson.exitCode, 0, liveDoctorJson.stderr);
        const liveData = (
          JSON.parse(liveDoctorJson.stdout) as {
            readonly data: {
              readonly daemonRunning: boolean;
              readonly node?: { readonly pid?: number };
              readonly diagnostics?: {
                readonly pid: number;
                readonly observedAt: string;
                readonly workerPool: {
                  readonly managedProcesses: readonly {
                    readonly pid: number;
                  }[];
                };
              };
            };
          }
        ).data;
        assert.equal(liveData.daemonRunning, true);
        assert.ok(liveData.node?.pid !== undefined);
        assert.ok(
          (liveData.diagnostics?.workerPool.managedProcesses.length ?? 0) >= 1,
          "Expected pooled worker process in live doctor snapshot",
        );

        const closeRes = await runSourceCliCommand({
          args: ["close", invokedData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeRes.exitCode, 0, closeRes.stderr);

        // Stop the daemon gracefully so the on-disk snapshot retains historical pid and workerPool data.
        const stopRes = await runSourceCliCommand({
          args: ["daemon", "stop"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(stopRes.exitCode, 0, stopRes.stderr);

        const staleJson = await runSourceCliCommand({
          args: ["doctor", "--no-refresh"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(staleJson.exitCode, 0, staleJson.stderr);
        const staleData = (
          JSON.parse(staleJson.stdout) as {
            readonly data: {
              readonly ok: boolean;
              readonly daemonRunning: boolean;
              readonly snapshotStatus: string;
              readonly node?: { readonly pid?: number };
              readonly diagnostics?: { readonly pid: number };
            };
          }
        ).data;
        assert.equal(staleData.ok, false);
        assert.equal(staleData.daemonRunning, false);
        assert.equal(staleData.snapshotStatus, "persisted_stale");
        assert.equal(staleData.node?.pid, undefined);
        assert.equal(staleData.diagnostics?.pid, liveData.node.pid);

        const staleText = await runSourceCliCommand({
          args: ["doctor", "--no-refresh", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(staleText.exitCode, 0, staleText.stderr);
        const firstLine = staleText.stdout.trim().split(/\r?\n/u)[0] ?? "";
        assert.match(firstLine, /daemonRunning=false/u);
        assert.match(firstLine, /snapshotStatus=persisted_stale/u);
        assert.equal(
          firstLine.includes("pid="),
          false,
          `Stopped doctor line 1 must not print stale pid=: ${firstLine}`,
        );
        assert.equal(
          staleText.stdout.includes("WorkerProcess:"),
          false,
          `Stopped doctor must not render exited historical workers as live WorkerProcess:\n${staleText.stdout}`,
        );
        assert.match(
          staleText.stdout,
          /PersistedSnapshot \(historical, daemon stopped\):/u,
        );
        assert.match(
          staleText.stdout,
          /PersistedWorkerPool \(historical, daemon stopped\):/u,
        );
      });
    },
  );

  void it(
    "prints WorktreeRetainedReason, WorktreeRetainedDetail, and LatestReply in star status text and indents ObservedTarget in star wait text",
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
        });

        const createRes = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(createRes.exitCode, 0, createRes.stderr);
        const created = (
          JSON.parse(createRes.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly workspace: { readonly worktreePath: string };
            };
          }
        ).data;

        const sendRes = await runSourceCliCommand({
          args: ["send", created.sessionId, "-p", "produce reply", "--detach"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendRes.exitCode, 0, sendRes.stderr);
        const turnId = (
          JSON.parse(sendRes.stdout) as {
            readonly data: { readonly turnId: string };
          }
        ).data.turnId;

        const waitText = await runSourceCliCommand({
          args: ["wait", turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitText.exitCode, 0, waitText.stderr);
        assert.match(waitText.stdout, /^  ObservedTarget: /mu);

        const closeRes = await runSourceCliCommand({
          args: ["close", created.sessionId, "--keep-worktree"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeRes.exitCode, 0, closeRes.stderr);

        const statusSessionText = await runSourceCliCommand({
          args: ["status", created.sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusSessionText.exitCode, 0, statusSessionText.stderr);
        assert.match(
          statusSessionText.stdout,
          /^WorktreeRetainedReason: explicit_keep$/mu,
        );
        assert.match(
          statusSessionText.stdout,
          /^WorktreeRetainedDetail: .+$/mu,
        );
        assert.match(
          statusSessionText.stdout,
          /^LatestReply: ECHO:produce reply$/mu,
        );

        const statusTurnText = await runSourceCliCommand({
          args: ["status", turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusTurnText.exitCode, 0, statusTurnText.stderr);
        assert.match(
          statusTurnText.stdout,
          /^WorktreeRetainedReason: explicit_keep$/mu,
        );
        assert.match(statusTurnText.stdout, /^WorktreeRetainedDetail: .+$/mu);

        const createHelp = await runSourceCliCommand({
          args: ["create", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const invokeHelp = await runSourceCliCommand({
          args: ["invoke", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const closeHelp = await runSourceCliCommand({
          args: ["close", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.match(createHelp.stdout, /--keep-worktree/u);
        assert.match(invokeHelp.stdout, /--keep-worktree/u);
        assert.match(closeHelp.stdout, /shared_in_use/u);
        assert.match(closeHelp.stdout, /explicit_keep/u);
      });
    },
  );
});
