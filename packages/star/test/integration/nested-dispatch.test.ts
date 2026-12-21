import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { createDaemonApp } from "../../src/daemon/app.ts";
import { DaemonCoordinator } from "../../src/daemon/coordinator.ts";
import { createIpcFetch } from "../../src/rpc/ipc-fetch.ts";
import {
  MANAGED_CALLER_HEADER,
  MANAGED_TOKEN_HEADER,
  MANAGED_WORKER_TOKEN_HEADER,
} from "../../src/shared/env.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import { packageRoot, withIsolatedTestEnv } from "../support/test-harness.ts";

const execFileAsync = promisify(execFile);

type CliRunResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

const STAR_CLI_PATH = path.join(packageRoot, "src/cli.ts");

async function runCliBin(
  entryPath: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): Promise<CliRunResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        "--disable-warning=ExperimentalWarning",
        "--conditions=source",
        entryPath,
        ...args,
      ],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: 30_000,
      },
    );
    return { exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as {
      readonly code?: number | string;
      readonly stdout?: string;
      readonly stderr?: string;
    };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
    };
  }
}

function runStarCli(
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: Readonly<Record<string, string | undefined>>;
  },
): Promise<CliRunResult> {
  return runCliBin(STAR_CLI_PATH, args, options);
}

function parseJson<T>(raw: string): T {
  return JSON.parse(raw) as T;
}

type CapturedCommandResult = {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly workerPid: number;
  readonly nativeSessionId: string;
  readonly hasCallerToken: boolean;
  readonly hasSessionIdEnv: boolean;
  readonly hasNestedHintEnv: boolean;
  readonly hasWorkerToken: boolean;
  readonly hubVars: readonly string[];
};

function readCapturedResult(filePath: string): CapturedCommandResult {
  return JSON.parse(readFileSync(filePath, "utf8")) as CapturedCommandResult;
}

function readEnvLog(
  filePath: string,
): readonly { readonly pid: number; readonly env: Record<string, string> }[] {
  return readFileSync(filePath, "utf8")
    .trim()
    .split(/\r?\n/u)
    .filter((line) => line.length > 0)
    .map(
      (line) =>
        JSON.parse(line) as {
          readonly pid: number;
          readonly env: Record<string, string>;
        },
    );
}

async function waitForFile(filePath: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(filePath)) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for file: ${filePath}`);
}

async function closeAllOpenSessions(
  client: ReturnType<typeof createStarClient>,
): Promise<void> {
  const listed = await client.listSessions({ allRepos: true, limit: 200 });
  for (const session of listed.items) {
    await client.closeSession({ sessionId: session.sessionId });
  }
}

void describe("session-scoped nested dispatch integration", () => {
  void it("supports explicit opt-in on create/invoke, rejects privilege change on send, detects idempotency conflict, and delegates across multiple layers with default-off children", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const layer1Out = path.join(ctx.rootDir, "out", "layer1-invoke.json");
      const layer1StatusOut = path.join(
        ctx.rootDir,
        "out",
        "layer1-status-unrelated.json",
      );
      const layer2Out = path.join(ctx.rootDir, "out", "layer2-invoke.json");
      const layer3ListOut = path.join(ctx.rootDir, "out", "layer3-list.json");
      const layer3InvokeOut = path.join(
        ctx.rootDir,
        "out",
        "layer3-invoke.json",
      );

      // 1. CLI default create is false; --allow-nested-dispatch enables it.
      const defaultCreate = await runStarCli(
        [
          "create",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--request-id",
          "req-nested-create",
        ],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(defaultCreate.exitCode, 0, defaultCreate.stderr);
      const defaultCreateData = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly allowNestedDispatch: boolean;
        };
      }>(defaultCreate.stdout).data;
      assert.equal(defaultCreateData.allowNestedDispatch, false);

      // 2. Reusing requestId with allowNestedDispatch=true fails with IDEMPOTENCY_CONFLICT.
      const conflictCreate = await runStarCli(
        [
          "create",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--allow-nested-dispatch",
          "--request-id",
          "req-nested-create",
        ],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(conflictCreate.exitCode, 1);
      assert.equal(
        parseJson<{ readonly data: { readonly code: string } }>(
          conflictCreate.stderr,
        ).data.code,
        "IDEMPOTENCY_CONFLICT",
      );

      // 3. star send cannot accept --allow-nested-dispatch (exit 2), SDK and RPC also reject it.
      const sendCliFlag = await runStarCli(
        [
          "send",
          defaultCreateData.sessionId,
          "--prompt",
          "hi",
          "--allow-nested-dispatch",
        ],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(sendCliFlag.exitCode, 2);

      const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
      await assert.rejects(
        () =>
          client.sendTurn({
            sessionId: defaultCreateData.sessionId,
            prompt: "hi",
            allowNestedDispatch: true,
          } as Parameters<typeof client.sendTurn>[0]),
        (err) =>
          isStarClientError(err) &&
          err.code === "ALLOW_NESTED_DISPATCH_FORBIDDEN",
      );

      const ipcFetch = createIpcFetch(ctx.socketPath);
      const rawSendRes = await ipcFetch(
        `http://star.local/v1/sessions/${defaultCreateData.sessionId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: "hi", allowNestedDispatch: true }),
        },
      );
      assert.equal(rawSendRes.status, 400);

      // 4. Create an unrelated session to verify authorized nested callers are NOT restricted to descendant branch.
      const unrelated = await client.createSession({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
      });

      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            displayName: "shared-model",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
        turns: [
          {
            matchPrompt: "LAYER1_TASK",
            resultText: "layer1-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "status",
                  unrelated.session.sessionId,
                ],
                outputFile: layer1StatusOut,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "invoke",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                  "--cwd",
                  ctx.repoDir,
                  "--prompt",
                  "LAYER2_TASK",
                  "--allow-nested-dispatch",
                  "--detach",
                ],
                outputFile: layer1Out,
              },
            ],
          },
          {
            matchPrompt: "LAYER2_TASK",
            resultText: "layer2-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "invoke",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                  "--cwd",
                  ctx.repoDir,
                  "--prompt",
                  "LAYER3_TASK",
                  "--detach",
                ],
                outputFile: layer2Out,
              },
            ],
          },
          {
            matchPrompt: "LAYER3_TASK",
            resultText: "layer3-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "list",
                  "--all-repos",
                ],
                outputFile: layer3ListOut,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "invoke",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                  "--cwd",
                  ctx.repoDir,
                  "--prompt",
                  "LAYER4_FORBIDDEN",
                  "--detach",
                ],
                outputFile: layer3InvokeOut,
              },
            ],
          },
        ],
      });

      // Invoke conflict check first with --request-id.
      const invokeRes = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--prompt",
          "LAYER1_TASK",
          "--allow-nested-dispatch",
          "--request-id",
          "req-nested-invoke",
        ],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(invokeRes.exitCode, 0, invokeRes.stderr);
      const layer1 = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly allowNestedDispatch: boolean;
        };
      }>(invokeRes.stdout).data;
      assert.equal(layer1.allowNestedDispatch, true);

      const invokeConflict = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--prompt",
          "LAYER1_TASK",
          "--request-id",
          "req-nested-invoke",
        ],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(invokeConflict.exitCode, 1);
      assert.equal(
        parseJson<{ readonly data: { readonly code: string } }>(
          invokeConflict.stderr,
        ).data.code,
        "IDEMPOTENCY_CONFLICT",
      );

      // Verify layer 1 read unrelated session successfully.
      const unrelatedStatusRes = readCapturedResult(layer1StatusOut);
      assert.equal(unrelatedStatusRes.status, 0, unrelatedStatusRes.stderr);
      assert.equal(
        parseJson<{
          readonly data: { readonly session: { readonly sessionId: string } };
        }>(unrelatedStatusRes.stdout).data.session.sessionId,
        unrelated.session.sessionId,
      );

      // Verify layer 2 was created with allowNestedDispatch=true and dispatchOrigin={sessionId: layer1, turnId: layer1.turnId}.
      const layer2InvokeRes = readCapturedResult(layer1Out);
      assert.equal(layer2InvokeRes.status, 0, layer2InvokeRes.stderr);
      const layer2 = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly allowNestedDispatch: boolean;
          readonly dispatchOrigin?: {
            readonly sessionId: string;
            readonly turnId?: string;
          };
        };
      }>(layer2InvokeRes.stdout).data;
      assert.equal(layer2.allowNestedDispatch, true);
      assert.deepStrictEqual(layer2.dispatchOrigin, {
        sessionId: layer1.sessionId,
        turnId: layer1.turnId,
      });

      // Wait for layer 2 and verify layer 3 defaults to allowNestedDispatch=false.
      await client.waitForTurns({ ids: [layer2.turnId], mode: "all" });
      const layer3InvokeRes = readCapturedResult(layer2Out);
      assert.equal(layer3InvokeRes.status, 0, layer3InvokeRes.stderr);
      const layer3 = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly allowNestedDispatch: boolean;
          readonly dispatchOrigin?: {
            readonly sessionId: string;
            readonly turnId?: string;
          };
        };
      }>(layer3InvokeRes.stdout).data;
      assert.equal(layer3.allowNestedDispatch, false);
      assert.deepStrictEqual(layer3.dispatchOrigin, {
        sessionId: layer2.sessionId,
        turnId: layer2.turnId,
      });

      // Wait for layer 3 and confirm it was denied both list and nested invoke!
      await client.waitForTurns({ ids: [layer3.turnId], mode: "all" });
      const l3List = readCapturedResult(layer3ListOut);
      assert.equal(l3List.status, 1);
      assert.equal(
        parseJson<{ readonly data: { readonly code: string } }>(l3List.stderr)
          .data.code,
        "MANAGED_RECURSION_FORBIDDEN",
      );
      const l3Invoke = readCapturedResult(layer3InvokeOut);
      assert.equal(l3Invoke.status, 1);
      assert.equal(
        parseJson<{ readonly data: { readonly code: string } }>(l3Invoke.stderr)
          .data.code,
        "MANAGED_RECURSION_FORBIDDEN",
      );

      // Verify status, list, and turns expose allowNestedDispatch and dispatchOrigin (structured + text).
      const statusText = await runStarCli(
        ["status", layer3.sessionId, "--output", "text"],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(statusText.exitCode, 0, statusText.stderr);
      assert.match(statusText.stdout, /nestedDispatch=false/u);
      assert.match(
        statusText.stdout,
        new RegExp(`DispatchOrigin: ${layer2.sessionId}/${layer2.turnId}`, "u"),
      );

      const listText = await runStarCli(
        ["list", "--all-repos", "--output", "text"],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(listText.exitCode, 0, listText.stderr);
      assert.match(
        listText.stdout,
        new RegExp(
          `${layer3.sessionId}.*nestedDispatch=false.*origin=${layer2.sessionId}/${layer2.turnId}`,
          "u",
        ),
      );

      const turnsText = await runStarCli(
        ["turns", layer3.sessionId, "--output", "text"],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(turnsText.exitCode, 0, turnsText.stderr);
      assert.match(
        turnsText.stdout,
        new RegExp(`origin=${layer2.sessionId}/${layer2.turnId}`, "u"),
      );

      await closeAllOpenSessions(client);
    });
  });

  void it("isolates default harness workers by authorization and strips STAR_HUB_* from managed workers", async (t) => {
    await withIsolatedTestEnv(
      t,
      {
        extraEnv: {
          STAR_HUB_INGEST_URL: "https://hub.example.invalid",
          STAR_HUB_INGEST_TOKEN: "super-secret-ingest-token",
        },
      },
      async (ctx) => {
        const authOut = path.join(ctx.rootDir, "out", "auth.json");
        const unauthListOut = path.join(ctx.rootDir, "out", "unauth-list.json");
        const unauthSpoofOut = path.join(
          ctx.rootDir,
          "out",
          "unauth-spoof.json",
        );

        ctx.writeFakeConfig({
          harnessVersion: "0.8.8",
          authenticated: true,
          models: [
            {
              model: "acme/shared-model",
              provider: "acme",
              displayName: "shared-model",
              supportedEfforts: ["low", "medium", "high"],
              defaultEffort: "medium",
            },
          ],
          turns: [
            {
              matchPrompt: "AUTHORIZED_DEFAULT",
              resultText: "auth-ok",
              runCommands: [
                {
                  bin: process.execPath,
                  args: [
                    "--disable-warning=ExperimentalWarning",
                    "--conditions=source",
                    STAR_CLI_PATH,
                    "list",
                    "--all-repos",
                  ],
                  outputFile: authOut,
                },
              ],
            },
            {
              matchPrompt: "UNAUTHORIZED_DEFAULT",
              resultText: "unauth-ok",
              runCommands: [
                {
                  bin: process.execPath,
                  args: [
                    "--disable-warning=ExperimentalWarning",
                    "--conditions=source",
                    STAR_CLI_PATH,
                    "list",
                    "--all-repos",
                  ],
                  outputFile: unauthListOut,
                },
                {
                  bin: process.execPath,
                  args: [
                    "--disable-warning=ExperimentalWarning",
                    "--conditions=source",
                    STAR_CLI_PATH,
                    "list",
                    "--all-repos",
                  ],
                  extraEnv: { STAR_MANAGED_NESTED_DISPATCH: "1" },
                  outputFile: unauthSpoofOut,
                },
              ],
            },
          ],
        });

        const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
        const authSession = await client.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: ctx.repoDir,
          prompt: "AUTHORIZED_DEFAULT",
          allowNestedDispatch: true,
        });
        assert.equal(authSession.turn.status, "completed");

        const unauthSession = await client.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          cwd: ctx.repoDir,
          prompt: "UNAUTHORIZED_DEFAULT",
        });
        assert.equal(unauthSession.turn.status, "completed");

        const authRes = readCapturedResult(authOut);
        const unauthRes = readCapturedResult(unauthListOut);
        const spoofRes = readCapturedResult(unauthSpoofOut);

        assert.notEqual(
          authRes.workerPid,
          unauthRes.workerPid,
          "Authorized and unauthorized sessions on default harnesses must use separate worker processes",
        );
        assert.equal(authRes.hasCallerToken, true);
        assert.equal(authRes.hasSessionIdEnv, true);
        assert.equal(authRes.hasNestedHintEnv, true);
        assert.equal(authRes.hasWorkerToken, true);
        assert.deepStrictEqual(authRes.hubVars, []);
        assert.equal(authRes.status, 0, authRes.stderr);

        assert.equal(unauthRes.hasCallerToken, true);
        assert.equal(unauthRes.hasSessionIdEnv, true);
        assert.equal(unauthRes.hasNestedHintEnv, false);
        assert.equal(unauthRes.hasWorkerToken, true);
        assert.deepStrictEqual(unauthRes.hubVars, []);
        assert.equal(unauthRes.status, 1);
        assert.equal(
          parseJson<{ readonly data: { readonly code: string } }>(
            unauthRes.stderr,
          ).data.code,
          "MANAGED_RECURSION_FORBIDDEN",
        );

        assert.equal(spoofRes.status, 1);
        assert.equal(
          parseJson<{ readonly data: { readonly code: string } }>(
            spoofRes.stderr,
          ).data.code,
          "MANAGED_RECURSION_FORBIDDEN",
        );

        await closeAllOpenSessions(client);
      },
    );
  });

  void it("isolates all concurrent sessions into exclusive processes, gates nested dispatch strictly on allowNestedDispatch, and never cross-wires auth across spoofing, exits, gc, close, or restart", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const envLogPath = path.join(ctx.rootDir, "out", "env-log.jsonl");
      const releaseAllFile = path.join(ctx.rootDir, "flags", "release-all");
      const auth1Started = path.join(ctx.rootDir, "flags", "auth1-started");
      const auth2Started = path.join(ctx.rootDir, "flags", "auth2-started");
      const norm1Started = path.join(ctx.rootDir, "flags", "norm1-started");
      const norm2Started = path.join(ctx.rootDir, "flags", "norm2-started");
      const auth1StatusOut = path.join(ctx.rootDir, "out", "auth1-status.json");
      const auth2StatusOut = path.join(ctx.rootDir, "out", "auth2-status.json");
      const norm1StatusOut = path.join(ctx.rootDir, "out", "norm1-status.json");
      const norm1InvokeOut = path.join(ctx.rootDir, "out", "norm1-invoke.json");
      const norm1WaitOut = path.join(ctx.rootDir, "out", "norm1-wait.json");
      const norm1InterruptOut = path.join(
        ctx.rootDir,
        "out",
        "norm1-interrupt.json",
      );
      const norm2StatusOut = path.join(ctx.rootDir, "out", "norm2-status.json");

      const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
      const targetOther = await client.createSession({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
      });

      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        recordEnvLogPath: envLogPath,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            displayName: "shared-model",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
        turns: [
          {
            matchPrompt: "CONC_AUTH_1",
            turnStartedFile: auth1Started,
            updates: [
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "ack_auth_1",
                content: { type: "text", text: "working" },
              },
            ],
            waitForFileBeforeTurnComplete: releaseAllFile,
            resultText: "auth-1-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "status",
                  targetOther.session.sessionId,
                ],
                outputFile: auth1StatusOut,
              },
            ],
          },
          {
            matchPrompt: "CONC_AUTH_2",
            turnStartedFile: auth2Started,
            updates: [
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "ack_auth_2",
                content: { type: "text", text: "working" },
              },
            ],
            waitForFileBeforeTurnComplete: releaseAllFile,
            resultText: "auth-2-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "status",
                  targetOther.session.sessionId,
                ],
                outputFile: auth2StatusOut,
              },
            ],
          },
          {
            matchPrompt: "CONC_NORM_1",
            turnStartedFile: norm1Started,
            updates: [
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "ack_norm_1",
                content: { type: "text", text: "working" },
              },
            ],
            waitForFileBeforeTurnComplete: releaseAllFile,
            resultText: "norm-1-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "status",
                  targetOther.session.sessionId,
                ],
                outputFile: norm1StatusOut,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "invoke",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                  "--cwd",
                  ctx.repoDir,
                  "--prompt",
                  "SHOULD_NOT_START",
                  "--detach",
                ],
                outputFile: norm1InvokeOut,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "wait",
                  targetOther.session.sessionId,
                ],
                outputFile: norm1WaitOut,
              },
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "interrupt",
                  targetOther.session.sessionId,
                ],
                outputFile: norm1InterruptOut,
              },
            ],
          },
          {
            matchPrompt: "CONC_NORM_2",
            turnStartedFile: norm2Started,
            updates: [
              {
                sessionUpdate: "agent_message_chunk",
                messageId: "ack_norm_2",
                content: { type: "text", text: "working" },
              },
            ],
            waitForFileBeforeTurnComplete: releaseAllFile,
            resultText: "norm-2-done",
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "status",
                  targetOther.session.sessionId,
                ],
                outputFile: norm2StatusOut,
              },
            ],
          },
          {
            matchPrompt: "CONC_CHILD",
            resultText: "conc-child-done",
          },
          {
            matchPrompt: "FOLLOWUP_OK",
            resultText: "followup-ok",
          },
        ],
      });

      // Start 4 concurrent sessions mixing CLI and SDK entrypoints: 2 authorized, 2 ordinary.
      const auth1Cli = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--prompt",
          "CONC_AUTH_1",
          "--allow-nested-dispatch",
          "--detach",
        ],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(auth1Cli.exitCode, 0, auth1Cli.stderr);
      const auth1 = parseJson<{
        readonly data: { readonly sessionId: string; readonly turnId: string };
      }>(auth1Cli.stdout).data;

      const auth2 = await client.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "CONC_AUTH_2",
        allowNestedDispatch: true,
      });

      const norm1Cli = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--prompt",
          "CONC_NORM_1",
          "--detach",
        ],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(norm1Cli.exitCode, 0, norm1Cli.stderr);
      const norm1 = parseJson<{
        readonly data: { readonly sessionId: string; readonly turnId: string };
      }>(norm1Cli.stdout).data;

      const norm2 = await client.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "CONC_NORM_2",
      });

      await Promise.all([
        waitForFile(auth1Started),
        waitForFile(auth2Started),
        waitForFile(norm1Started),
        waitForFile(norm2Started),
        waitForFile(auth1StatusOut),
        waitForFile(auth2StatusOut),
        waitForFile(norm1StatusOut),
        waitForFile(norm1InvokeOut),
        waitForFile(norm1WaitOut),
        waitForFile(norm1InterruptOut),
        waitForFile(norm2StatusOut),
      ]);

      // Verify exact worker isolation and ordinary-session reuse through public `star doctor`.
      const doctorCli = await runStarCli(
        ["doctor", "--cwd", ctx.repoDir, "--no-refresh"],
        {
          cwd: ctx.repoDir,
          env: ctx.env,
        },
      );
      assert.equal(doctorCli.exitCode, 0, doctorCli.stderr);
      const doctorPayload = parseJson<{
        readonly data: {
          readonly diagnostics: {
            readonly workerPool: {
              readonly hits: number;
              readonly managedProcesses: readonly {
                readonly pid: number;
                readonly harness: string;
                readonly activeSessions: number;
              }[];
            };
          };
        };
      }>(doctorCli.stdout).data;
      const mcodeProcs =
        doctorPayload.diagnostics.workerPool.managedProcesses.filter(
          (proc) => proc.harness === "mcode",
        );
      assert.equal(mcodeProcs.length, 4);

      const auth1Cmd = readCapturedResult(auth1StatusOut);
      const auth2Cmd = readCapturedResult(auth2StatusOut);
      const norm1StatusCmd = readCapturedResult(norm1StatusOut);
      const norm1InvokeCmd = readCapturedResult(norm1InvokeOut);
      const norm1WaitCmd = readCapturedResult(norm1WaitOut);
      const norm1InterruptCmd = readCapturedResult(norm1InterruptOut);
      const norm2StatusCmd = readCapturedResult(norm2StatusOut);

      // Every session (ordinary and authorized) owns its own exclusive PID.
      const pidNorm1 = norm1StatusCmd.workerPid;
      const pidNorm2 = norm2StatusCmd.workerPid;
      const pidAuth1 = auth1Cmd.workerPid;
      const pidAuth2 = auth2Cmd.workerPid;
      assert.equal(new Set([pidNorm1, pidNorm2, pidAuth1, pidAuth2]).size, 4);
      for (const pid of [pidNorm1, pidNorm2, pidAuth1, pidAuth2]) {
        assert.equal(mcodeProcs.find((p) => p.pid === pid)?.activeSessions, 1);
      }

      for (const cmd of [auth1Cmd, auth2Cmd]) {
        assert.equal(cmd.hasCallerToken, true);
        assert.equal(cmd.hasSessionIdEnv, true);
        assert.equal(cmd.hasNestedHintEnv, true);
        assert.equal(cmd.hasWorkerToken, true);
        assert.equal(cmd.status, 0, cmd.stderr);
        assert.equal(
          parseJson<{
            readonly data: { readonly session: { readonly sessionId: string } };
          }>(cmd.stdout).data.session.sessionId,
          targetOther.session.sessionId,
        );
      }

      for (const denied of [
        norm1StatusCmd,
        norm1InvokeCmd,
        norm1WaitCmd,
        norm1InterruptCmd,
        norm2StatusCmd,
      ]) {
        assert.equal(denied.hasCallerToken, true);
        assert.equal(denied.hasSessionIdEnv, true);
        assert.equal(denied.hasNestedHintEnv, false);
        assert.equal(denied.hasWorkerToken, true);
        assert.equal(denied.status, 1);
        assert.equal(
          parseJson<{ readonly data: { readonly code: string } }>(denied.stderr)
            .data.code,
          "MANAGED_RECURSION_FORBIDDEN",
        );
      }

      const envEntries = readEnvLog(envLogPath);
      const norm1WorkerEnv = envEntries.find(
        (entry) => entry.pid === pidNorm1,
      )?.env;
      const auth1WorkerEnv = envEntries.find(
        (entry) => entry.pid === pidAuth1,
      )?.env;
      const auth2WorkerEnv = envEntries.find(
        (entry) => entry.pid === pidAuth2,
      )?.env;
      assert.ok(norm1WorkerEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(norm1WorkerEnv?.STAR_MANAGED_WORKER_TOKEN);
      assert.equal(norm1WorkerEnv?.STAR_MANAGED_NESTED_DISPATCH, undefined);
      assert.ok(auth1WorkerEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(auth1WorkerEnv?.STAR_MANAGED_WORKER_TOKEN);
      assert.ok(auth2WorkerEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(auth2WorkerEnv?.STAR_MANAGED_WORKER_TOKEN);

      // While both authorized sessions are active, dispatch children using each session's real tokens.
      const spawnFromAuth = async (workerEnv: Record<string, string>) => {
        const res = await runStarCli(
          [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--cwd",
            ctx.repoDir,
            "--prompt",
            "CONC_CHILD",
            "--detach",
          ],
          {
            cwd: ctx.repoDir,
            env: {
              ...ctx.env,
              STAR_MANAGED: "1",
              STAR_MANAGED_CALLER_TOKEN: workerEnv.STAR_MANAGED_CALLER_TOKEN,
              STAR_MANAGED_WORKER_TOKEN: workerEnv.STAR_MANAGED_WORKER_TOKEN,
              STAR_MANAGED_NESTED_DISPATCH: "1",
            },
          },
        );
        assert.equal(res.exitCode, 0, res.stderr);
        return parseJson<{
          readonly data: {
            readonly sessionId: string;
            readonly allowNestedDispatch: boolean;
            readonly dispatchOrigin?: {
              readonly sessionId: string;
              readonly turnId?: string;
            };
          };
        }>(res.stdout).data;
      };
      const spawnedChild1 = await spawnFromAuth(auth1WorkerEnv);
      const spawnedChild2 = await spawnFromAuth(auth2WorkerEnv);
      assert.equal(spawnedChild1.allowNestedDispatch, false);
      assert.deepStrictEqual(spawnedChild1.dispatchOrigin, {
        sessionId: auth1.sessionId,
        turnId: auth1.turnId,
      });
      assert.equal(spawnedChild2.allowNestedDispatch, false);
      assert.deepStrictEqual(spawnedChild2.dispatchOrigin, {
        sessionId: auth2.session.sessionId,
        turnId: auth2.turn.turnId,
      });

      // Release concurrent turns and settle spawned children before testing fault/eviction/restart isolation.
      mkdirSync(path.dirname(releaseAllFile), { recursive: true });
      writeFileSync(releaseAllFile, "go", "utf8");
      await client.waitForTurns({
        ids: [
          auth1.turnId,
          auth2.turn.turnId,
          norm1.turnId,
          norm2.turn.turnId,
          spawnedChild1.sessionId,
          spawnedChild2.sessionId,
        ],
        mode: "all",
      });

      const ipcFetch = createIpcFetch(ctx.socketPath);

      // Forging native session env vars on an ordinary worker is rejected by CLI and IPC.
      for (const forgedEnv of [
        { MCODE_SESSION_ID: auth1Cmd.nativeSessionId },
        { CODEX_THREAD_ID: auth1Cmd.nativeSessionId },
      ]) {
        const forgedCli = await runStarCli(
          ["status", targetOther.session.sessionId],
          {
            cwd: ctx.repoDir,
            env: {
              ...ctx.env,
              STAR_MANAGED: "1",
              STAR_MANAGED_WORKER_TOKEN:
                norm1WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
              ...forgedEnv,
            },
          },
        );
        assert.equal(forgedCli.exitCode, 1);
        assert.equal(
          parseJson<{ readonly data: { readonly code: string } }>(
            forgedCli.stderr,
          ).data.code,
          "MANAGED_RECURSION_FORBIDDEN",
        );
      }

      // Missing callerToken and cross-process borrowed callerToken are rejected with 403.
      for (const badHeaders of [
        {
          [MANAGED_CALLER_HEADER]: "1",
          [MANAGED_WORKER_TOKEN_HEADER]:
            norm1WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
        },
        {
          [MANAGED_CALLER_HEADER]: "1",
          [MANAGED_TOKEN_HEADER]: auth1WorkerEnv.STAR_MANAGED_CALLER_TOKEN,
          [MANAGED_WORKER_TOKEN_HEADER]:
            norm1WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
        },
        {
          [MANAGED_CALLER_HEADER]: "1",
          [MANAGED_TOKEN_HEADER]: auth1WorkerEnv.STAR_MANAGED_CALLER_TOKEN,
          [MANAGED_WORKER_TOKEN_HEADER]:
            auth2WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
        },
      ]) {
        const deniedRes = await ipcFetch(
          "http://star.local/v1/sessions?allRepos=true",
          { method: "GET", headers: badHeaders },
        );
        assert.equal(deniedRes.status, 403);
        assert.equal(
          ((await deniedRes.json()) as { readonly code: string }).code,
          "MANAGED_RECURSION_FORBIDDEN",
        );
      }

      // Worker-only token without callerToken never resolves write origin.
      const originWithoutCallerToken = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_WORKER_TOKEN_HEADER]:
              norm1WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(originWithoutCallerToken.status, 200);
      assert.deepStrictEqual(await originWithoutCallerToken.json(), {
        resolved: false,
      });

      // Ordinary session's callerToken + matching exclusive workerToken resolves write origin.
      const originWithNormToken = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: norm1WorkerEnv.STAR_MANAGED_CALLER_TOKEN,
            [MANAGED_WORKER_TOKEN_HEADER]:
              norm1WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(originWithNormToken.status, 200);
      assert.deepStrictEqual(await originWithNormToken.json(), {
        resolved: true,
        origin: {
          sessionId: norm1.sessionId,
          archiveMode: "local_only",
        },
      });

      // resolve-write-origin rejects external sessionId in query or body.
      const badQuery = await ipcFetch(
        `http://star.local/v1/managed/resolve-write-origin?sessionId=${auth1.sessionId}`,
        { method: "POST" },
      );
      assert.equal(badQuery.status, 400);
      const badBody = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: auth1.sessionId }),
        },
      );
      assert.equal(badBody.status, 400);

      // Unexpected exclusive process exit revokes old workerToken; follow-up turn spawns a fresh exclusive PID.
      process.kill(pidAuth1, "SIGKILL");
      const waitRevoked = Date.now() + 5000;
      while (Date.now() < waitRevoked) {
        const check = await ipcFetch(
          "http://star.local/v1/sessions?allRepos=true",
          {
            method: "GET",
            headers: {
              [MANAGED_CALLER_HEADER]: "1",
              [MANAGED_TOKEN_HEADER]: auth1WorkerEnv.STAR_MANAGED_CALLER_TOKEN,
              [MANAGED_WORKER_TOKEN_HEADER]:
                auth1WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
            },
          },
        );
        if (check.status === 403) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const afterCrash = await ipcFetch(
        "http://star.local/v1/sessions?allRepos=true",
        {
          method: "GET",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: auth1WorkerEnv.STAR_MANAGED_CALLER_TOKEN,
            [MANAGED_WORKER_TOKEN_HEADER]:
              auth1WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(afterCrash.status, 403);

      // `star gc` evicts idle exclusive workers and revokes their worker tokens.
      const gcRes = await client.gc({ idleMs: 0 });
      assert.ok(gcRes.evictedWorkerCount >= 1);
      const afterGc = await ipcFetch(
        "http://star.local/v1/sessions?allRepos=true",
        {
          method: "GET",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: auth2WorkerEnv.STAR_MANAGED_CALLER_TOKEN,
            [MANAGED_WORKER_TOKEN_HEADER]:
              auth2WorkerEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(afterGc.status, 403);

      // Closing auth2 revokes its callerToken even when workerToken is omitted.
      await client.closeSession({ sessionId: auth2.session.sessionId });
      const afterClose = await ipcFetch(
        "http://star.local/v1/sessions?allRepos=true",
        {
          method: "GET",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: auth2WorkerEnv.STAR_MANAGED_CALLER_TOKEN,
          },
        },
      );
      assert.equal(afterClose.status, 403);

      // Follow-up turn on still-open auth1 spawns a fresh exclusive PID distinct from shared and earlier PIDs.
      const envCountBeforeRestart = readEnvLog(envLogPath).length;
      const auth1FollowUp = await client.sendTurnAndWait({
        sessionId: auth1.sessionId,
        prompt: "FOLLOWUP_OK",
      });
      assert.equal(auth1FollowUp.turn.status, "completed");
      const postCrashEntries = readEnvLog(envLogPath).slice(
        envCountBeforeRestart,
      );
      const newAuth1Env = postCrashEntries.find(
        (entry) => entry.env.STAR_MANAGED_CALLER_TOKEN !== undefined,
      );
      assert.ok(newAuth1Env);
      assert.equal(
        new Set([pidNorm1, pidNorm2, pidAuth1, pidAuth2, newAuth1Env.pid]).size,
        5,
      );

      // Restart daemon: pre-restart tokens are invalidated completely; fresh exclusive worker is spawned next turn.
      const envCountBeforeDaemonStop = readEnvLog(envLogPath).length;
      await client.stopDaemon();
      const afterRestartStart = await client.startDaemon();
      assert.equal(afterRestartStart.running, true);
      const afterRestartCheck = await client.doctor({
        cwd: ctx.repoDir,
        refresh: false,
      });
      assert.equal(afterRestartCheck.daemonRunning, true);
      const afterRestartIpc = createIpcFetch(ctx.socketPath);
      const afterRestartDenied = await afterRestartIpc(
        "http://star.local/v1/sessions?allRepos=true",
        {
          method: "GET",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]:
              newAuth1Env.env.STAR_MANAGED_CALLER_TOKEN ?? "",
          },
        },
      );
      assert.equal(afterRestartDenied.status, 403);

      const auth1PostRestart = await client.sendTurnAndWait({
        sessionId: auth1.sessionId,
        prompt: "FOLLOWUP_OK",
      });
      assert.equal(auth1PostRestart.turn.status, "completed");
      const norm1PostRestart = await client.sendTurnAndWait({
        sessionId: norm1.sessionId,
        prompt: "FOLLOWUP_OK",
      });
      assert.equal(norm1PostRestart.turn.status, "completed");
      const postRestartEntries = readEnvLog(envLogPath).slice(
        envCountBeforeDaemonStop,
      );
      const postRestartAuthEntry = postRestartEntries.find(
        (entry) => entry.env.STAR_MANAGED_NESTED_DISPATCH === "1",
      );
      const postRestartNormEntry = postRestartEntries.find(
        (entry) => entry.env.STAR_MANAGED_NESTED_DISPATCH === undefined,
      );
      assert.ok(postRestartAuthEntry && postRestartNormEntry);
      assert.notEqual(postRestartAuthEntry.pid, postRestartNormEntry.pid);
      assert.notEqual(
        postRestartAuthEntry.env.STAR_MANAGED_CALLER_TOKEN,
        newAuth1Env.env.STAR_MANAGED_CALLER_TOKEN,
      );

      await closeAllOpenSessions(client);
    });
  });

  void it("allows dispatch with omitted turnId when the authorized session's upper turn is unknown", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const envLogPath = path.join(ctx.rootDir, "out", "unknown-env-log.jsonl");
      const releaseParent = path.join(
        ctx.rootDir,
        "flags",
        "release-unknown-parent",
      );
      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        recordEnvLogPath: envLogPath,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            displayName: "shared-model",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
        turns: [
          {
            matchPrompt: "STALL_DISPATCH_ACK",
            waitForFileBeforeTurnStart: releaseParent,
            resultText: "parent-eventually-done",
          },
          {
            matchPrompt: "CHILD_DURING_UNKNOWN",
            resultText: "child-ok",
          },
        ],
      });

      const storage = new StarStorage({
        dbPath: path.join(ctx.stateDir, "star.sqlite"),
        stateDir: ctx.stateDir,
        nodeId: "node_unknown_origin",
        daemonInstanceId: "dmn_unknown_origin",
      });
      const coordinator = new DaemonCoordinator({
        storage,
        daemonEnv: ctx.env,
        dbInitMs: 0,
        dispatchAckTimeoutMs: 120,
      });
      const app = createDaemonApp(coordinator);

      try {
        const parentRes = await app.request("/v1/sessions/invoke", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
            prompt: "STALL_DISPATCH_ACK",
            allowNestedDispatch: true,
          }),
        });
        assert.equal(parentRes.status, 201);
        const parent = (await parentRes.json()) as {
          readonly session: { readonly sessionId: string };
          readonly turn: { readonly turnId: string };
        };

        const waitUnknown = await coordinator.waitForTurns({
          targets: [parent.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.equal(waitUnknown.ok, true);
        if (!waitUnknown.ok) return;
        assert.deepStrictEqual(waitUnknown.body.unknownTurnIds, [
          parent.turn.turnId,
        ]);

        const envEntries = readEnvLog(envLogPath);
        const parentEnv = envEntries.find(
          (entry) => entry.env.STAR_MANAGED_CALLER_TOKEN !== undefined,
        )?.env;
        assert.ok(parentEnv?.STAR_MANAGED_CALLER_TOKEN);
        assert.ok(parentEnv?.STAR_MANAGED_WORKER_TOKEN);

        const childRes = await app.request("/v1/sessions/invoke", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: parentEnv.STAR_MANAGED_CALLER_TOKEN,
            [MANAGED_WORKER_TOKEN_HEADER]: parentEnv.STAR_MANAGED_WORKER_TOKEN,
          },
          body: JSON.stringify({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: ctx.repoDir,
            prompt: "CHILD_DURING_UNKNOWN",
          }),
        });
        assert.equal(childRes.status, 201);
        const child = (await childRes.json()) as {
          readonly session: {
            readonly sessionId: string;
            readonly dispatchOrigin?: {
              readonly sessionId: string;
              readonly turnId?: string;
            };
          };
          readonly turn: {
            readonly turnId: string;
            readonly dispatchOrigin?: {
              readonly sessionId: string;
              readonly turnId?: string;
            };
          };
        };
        assert.deepStrictEqual(child.session.dispatchOrigin, {
          sessionId: parent.session.sessionId,
        });
        assert.equal(child.session.dispatchOrigin?.turnId, undefined);
        assert.deepStrictEqual(child.turn.dispatchOrigin, {
          sessionId: parent.session.sessionId,
        });
        assert.equal(child.turn.dispatchOrigin?.turnId, undefined);

        await coordinator.waitForTurns({
          targets: [child.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        mkdirSync(path.dirname(releaseParent), { recursive: true });
        writeFileSync(releaseParent, "go", "utf8");
        await coordinator.waitForTurns({
          targets: [parent.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        await coordinator.closeSession(child.session.sessionId);
        await coordinator.closeSession(parent.session.sessionId);
      } finally {
        await coordinator.shutdown();
        storage.close();
      }
    });
  });

  void it("allows dispatch with omitted turnId when authorized session has no active turn, and restricts unauthorized session callers strictly to write-origin", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const envLogPath = path.join(ctx.rootDir, "out", "env-log.jsonl");
      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        recordEnvLogPath: envLogPath,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            displayName: "shared-model",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
        turns: [{ matchPromptIncludes: "RUN_", resultText: "done" }],
      });

      const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
      const authSession = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "RUN_AUTH_FINISHED",
        allowNestedDispatch: true,
      });
      assert.equal(authSession.turn.status, "completed");

      const unauthSingle = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "RUN_UNAUTH_SINGLE",
      });
      assert.equal(unauthSingle.turn.status, "completed");

      const envEntries = readEnvLog(envLogPath);
      const authEnv = envEntries.find(
        (entry) => entry.env.STAR_MANAGED_NESTED_DISPATCH === "1",
      )?.env;
      const unauthEnv = envEntries.find(
        (entry) =>
          entry.env.STAR_MANAGED_NESTED_DISPATCH === undefined &&
          entry.env.STAR_MANAGED_CALLER_TOKEN !== undefined &&
          entry.env.STAR_MANAGED_WORKER_TOKEN !== undefined,
      )?.env;
      assert.ok(authEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(unauthEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(unauthEnv?.STAR_MANAGED_WORKER_TOKEN);

      // Unauthorized session resolves write-origin strictly via its session caller token + exclusive worker token.
      const ipcFetch = createIpcFetch(ctx.socketPath);
      const writeOriginRes = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_CALLER_TOKEN,
            [MANAGED_WORKER_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(writeOriginRes.status, 200);
      assert.deepStrictEqual(await writeOriginRes.json(), {
        resolved: true,
        origin: {
          sessionId: unauthSingle.session.sessionId,
          archiveMode: "local_only",
        },
      });

      // Worker token alone (without callerToken) never resolves write origin.
      const workerOnlyOriginRes = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_WORKER_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(workerOnlyOriginRes.status, 200);
      assert.deepStrictEqual(await workerOnlyOriginRes.json(), {
        resolved: false,
      });

      const listDenied = await ipcFetch(
        "http://star.local/v1/sessions?allRepos=true",
        {
          method: "GET",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_CALLER_TOKEN,
            [MANAGED_WORKER_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(listDenied.status, 403);
      assert.equal(
        ((await listDenied.json()) as { readonly code: string }).code,
        "MANAGED_RECURSION_FORBIDDEN",
      );

      // Authorized session is still open with NO active turn: dispatch succeeds with turnId omitted.
      const nestedAfterTurn = await runStarCli(
        [
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "--cwd",
          ctx.repoDir,
          "--prompt",
          "RUN_CHILD_UNKNOWN_ORIGIN_TURN",
          "--detach",
        ],
        {
          cwd: ctx.repoDir,
          env: {
            ...ctx.env,
            STAR_MANAGED: "1",
            STAR_MANAGED_CALLER_TOKEN: authEnv.STAR_MANAGED_CALLER_TOKEN,
            STAR_MANAGED_WORKER_TOKEN: authEnv.STAR_MANAGED_WORKER_TOKEN,
            STAR_MANAGED_NESTED_DISPATCH: "1",
          },
        },
      );
      assert.equal(nestedAfterTurn.exitCode, 0, nestedAfterTurn.stderr);
      const child = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly turnId: string;
          readonly dispatchOrigin?: {
            readonly sessionId: string;
            readonly turnId?: string;
          };
        };
      }>(nestedAfterTurn.stdout).data;
      assert.deepStrictEqual(child.dispatchOrigin, {
        sessionId: authSession.session.sessionId,
      });
      assert.equal(child.dispatchOrigin?.turnId, undefined);
      await client.waitForTurns({ ids: [child.turnId], mode: "all" });

      // Text status output shows omitted turn explicitly as `(turn unknown)`.
      const childStatusText = await runStarCli(
        ["status", child.sessionId, "--output", "text"],
        { cwd: ctx.repoDir, env: ctx.env },
      );
      assert.equal(childStatusText.exitCode, 0, childStatusText.stderr);
      assert.match(
        childStatusText.stdout,
        new RegExp(
          `DispatchOrigin: ${authSession.session.sessionId} \\(turn unknown\\)`,
          "u",
        ),
      );

      // Even after a second unauthorized session runs concurrently/subsequently, the first session's
      // exclusive callerToken + workerToken continues to resolve its own write origin.
      const secondUnauth = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "RUN_UNAUTH_SECOND",
      });
      assert.equal(secondUnauth.turn.status, "completed");
      const writeOriginAfterSecond = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_CALLER_TOKEN,
            [MANAGED_WORKER_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(writeOriginAfterSecond.status, 200);
      assert.deepStrictEqual(await writeOriginAfterSecond.json(), {
        resolved: true,
        origin: {
          sessionId: unauthSingle.session.sessionId,
          archiveMode: "local_only",
        },
      });

      await closeAllOpenSessions(client);
    });
  });

  void it("keeps accepted child turns running independently after the upper turn is interrupted, and allows independent wait and interrupt", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const childInvokeOut = path.join(ctx.rootDir, "out", "child-invoke.json");
      const childStartedFile = path.join(ctx.rootDir, "flags", "child-started");
      const parentStartedFile = path.join(
        ctx.rootDir,
        "flags",
        "parent-started",
      );
      const releaseChildFile = path.join(ctx.rootDir, "flags", "release-child");

      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            displayName: "shared-model",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
        turns: [
          {
            matchPrompt: "PARENT_SPAWNER",
            turnStartedFile: parentStartedFile,
            hangUntilInterrupt: true,
            runCommands: [
              {
                bin: process.execPath,
                args: [
                  "--disable-warning=ExperimentalWarning",
                  "--conditions=source",
                  STAR_CLI_PATH,
                  "invoke",
                  "--harness",
                  "mcode",
                  "--model",
                  "acme/shared-model",
                  "--workspace",
                  "inherit",
                  "--cwd",
                  ctx.repoDir,
                  "--prompt",
                  "LONG_CHILD",
                  "--detach",
                ],
                outputFile: childInvokeOut,
              },
            ],
          },
          {
            matchPrompt: "LONG_CHILD",
            turnStartedFile: childStartedFile,
            waitForFileBeforeTurnComplete: releaseChildFile,
            resultText: "child-finished-independently",
          },
          {
            matchPrompt: "FOLLOWUP_CHILD",
            resultText: "child-followup-ok",
          },
          {
            matchPrompt: "HANG_CHILD",
            hangUntilInterrupt: true,
          },
        ],
      });

      const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
      const parent = await client.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "PARENT_SPAWNER",
        allowNestedDispatch: true,
      });

      await waitForFile(childInvokeOut);
      await waitForFile(childStartedFile);
      const childInvokeRes = readCapturedResult(childInvokeOut);
      assert.equal(childInvokeRes.status, 0, childInvokeRes.stderr);
      const child = parseJson<{
        readonly data: { readonly sessionId: string; readonly turnId: string };
      }>(childInvokeRes.stdout).data;

      // Interrupt parent while child is still running.
      await client.interrupt({ turnId: parent.turn.turnId });
      const parentSettled = await client.waitForTurns({
        ids: [parent.turn.turnId],
        mode: "all",
      });
      assert.equal(parentSettled.turns[0]?.status, "interrupted");

      // Child must still be running and traceable via dispatchOrigin.
      const childStatusWhileRunning = await client.getTurnStatus({
        turnId: child.turnId,
      });
      assert.equal(childStatusWhileRunning.turn.status, "running");
      assert.deepStrictEqual(childStatusWhileRunning.turn.dispatchOrigin, {
        sessionId: parent.session.sessionId,
        turnId: parent.turn.turnId,
      });

      // Release child so it finishes cleanly, then confirm follow-up turn works.
      mkdirSync(path.dirname(releaseChildFile), { recursive: true });
      writeFileSync(releaseChildFile, "go", "utf8");
      const childWait = await client.waitForTurns({
        ids: [child.turnId],
        mode: "all",
      });
      assert.equal(childWait.turns[0]?.status, "completed");
      assert.equal(
        childWait.turns[0]?.resultText,
        "child-finished-independently",
      );

      const followUp = await client.sendTurnAndWait({
        sessionId: child.sessionId,
        prompt: "FOLLOWUP_CHILD",
      });
      assert.equal(followUp.turn.status, "completed");
      assert.equal(followUp.turn.resultText, "child-followup-ok");

      // Also verify an independent accepted child turn can be interrupted without affecting sibling sessions.
      const interruptibleChild = await client.invoke({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "HANG_CHILD",
      });
      await client.interrupt({ turnId: interruptibleChild.turn.turnId });
      const interruptedChild = await client.waitForTurns({
        ids: [interruptibleChild.turn.turnId],
        mode: "all",
      });
      assert.equal(interruptedChild.turns[0]?.status, "interrupted");

      await closeAllOpenSessions(client);
    });
  });

  void it("denies star-hub, setup, daemon controls, and /v1/daemon|config under both authorizations, with zero side effects when unauthenticated or stopped", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const envLogPath = path.join(ctx.rootDir, "out", "env-log.jsonl");
      ctx.writeFakeConfig({
        harnessVersion: "0.8.8",
        authenticated: true,
        recordEnvLogPath: envLogPath,
        models: [
          {
            model: "acme/shared-model",
            provider: "acme",
            displayName: "shared-model",
            supportedEfforts: ["low", "medium", "high"],
            defaultEffort: "medium",
          },
        ],
        turns: [{ matchPromptIncludes: "CAPTURE_", resultText: "ok" }],
      });

      const client = createStarClient({ cwd: ctx.repoDir, env: ctx.env });
      await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "CAPTURE_AUTH",
        allowNestedDispatch: true,
      });
      await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "CAPTURE_UNAUTH",
      });

      const envEntries = readEnvLog(envLogPath);
      const authEnv = envEntries.find(
        (entry) => entry.env.STAR_MANAGED_NESTED_DISPATCH === "1",
      )?.env;
      const unauthEnv = envEntries.find(
        (entry) =>
          entry.env.STAR_MANAGED_NESTED_DISPATCH === undefined &&
          entry.env.STAR_MANAGED_CALLER_TOKEN !== undefined &&
          entry.env.STAR_MANAGED_WORKER_TOKEN !== undefined,
      )?.env;
      assert.ok(authEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(unauthEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(unauthEnv?.STAR_MANAGED_WORKER_TOKEN);

      const daemonBefore = await client.getDaemonStatus();
      assert.equal(daemonBefore.running, true);
      const configPath = path.join(ctx.stateDir, "config.json");
      const configExistedBefore = existsSync(configPath);

      for (const managedEnv of [
        {
          ...ctx.env,
          STAR_MANAGED: "1",
          STAR_MANAGED_CALLER_TOKEN: authEnv.STAR_MANAGED_CALLER_TOKEN,
          STAR_MANAGED_WORKER_TOKEN: authEnv.STAR_MANAGED_WORKER_TOKEN,
          STAR_MANAGED_NESTED_DISPATCH: "1",
        },
        {
          ...ctx.env,
          STAR_MANAGED: "1",
          STAR_MANAGED_WORKER_TOKEN: unauthEnv.STAR_MANAGED_WORKER_TOKEN,
        },
      ]) {
        // star setup and star daemon are always forbidden even with nested dispatch token
        // (star-hub managed rejection is covered in packages/star-hub and packages/e2e).
        for (const args of [
          ["setup", "--no-hub"],
          ["--output", "text", "setup", "--no-hub"],
          ["daemon", "status"],
          ["daemon", "stop"],
        ]) {
          const res = await runStarCli(args, {
            cwd: ctx.repoDir,
            env: managedEnv,
          });
          assert.equal(res.exitCode, 1);
          assert.equal(
            parseJson<{ readonly data: { readonly code: string } }>(res.stderr)
              .data.code,
            "MANAGED_RECURSION_FORBIDDEN",
          );
        }
      }

      // SDK node/daemon ops reject under authorized managed env.
      const managedClient = createStarClient({
        cwd: ctx.repoDir,
        env: {
          ...ctx.env,
          STAR_MANAGED: "1",
          STAR_MANAGED_CALLER_TOKEN: authEnv.STAR_MANAGED_CALLER_TOKEN,
          STAR_MANAGED_WORKER_TOKEN: authEnv.STAR_MANAGED_WORKER_TOKEN,
          STAR_MANAGED_NESTED_DISPATCH: "1",
        },
      });
      for (const op of [
        () => managedClient.configureNode({ noHub: true }),
        () => managedClient.getDaemonStatus(),
        () => managedClient.startDaemon(),
        () => managedClient.stopDaemon(),
        () => managedClient.restartDaemon(),
      ]) {
        await assert.rejects(
          op,
          (err) =>
            isStarClientError(err) &&
            err.category === "managed_forbidden" &&
            err.code === "MANAGED_RECURSION_FORBIDDEN",
        );
      }

      // Direct IPC /v1/daemon/*, /v1/config/*, and /diagnostics reject authorized managed headers.
      const ipcFetch = createIpcFetch(ctx.socketPath);
      for (const [method, reqPath] of [
        ["GET", "/v1/daemon/status"],
        ["POST", "/v1/daemon/stop"],
        ["POST", "/v1/config/apply"],
        ["GET", "/diagnostics"],
      ] as const) {
        const res = await ipcFetch(`http://star.local${reqPath}`, {
          method,
          headers: {
            "content-type": "application/json",
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_TOKEN_HEADER]: authEnv.STAR_MANAGED_CALLER_TOKEN,
          },
          ...(method === "POST" ? { body: "{}" } : {}),
        });
        assert.equal(res.status, 403, `Expected 403 for ${method} ${reqPath}`);
        assert.equal(
          ((await res.json()) as { readonly code: string }).code,
          "MANAGED_RECURSION_FORBIDDEN",
        );
      }

      // Config and daemon PID remain untouched.
      assert.equal(existsSync(configPath), configExistedBefore);
      const daemonAfter = await client.getDaemonStatus();
      assert.equal(daemonAfter.running, true);
      if (daemonBefore.running && daemonAfter.running) {
        assert.equal(daemonAfter.pid, daemonBefore.pid);
      }

      // Managed caller with credentials pointing at a non-running stateDir never spawns or creates stateDir.
      const untouchedStateDir = path.join(ctx.rootDir, "never-created-state");
      const untouchedSocket = path.join(ctx.rootDir, "never-created.sock");
      assert.throws(
        () =>
          createStarClient({
            cwd: ctx.repoDir,
            stateDir: untouchedStateDir,
            socketPath: untouchedSocket,
            env: {
              ...ctx.env,
              STAR_MANAGED: "1",
              STAR_MANAGED_CALLER_TOKEN: authEnv.STAR_MANAGED_CALLER_TOKEN,
            },
          }),
        (err) =>
          isStarClientError(err) &&
          err.category === "managed_forbidden" &&
          err.code === "MANAGED_RECURSION_FORBIDDEN",
      );
      const stoppedManagedClient = createStarClient({
        cwd: ctx.repoDir,
        stateDir: untouchedStateDir,
        socketPath: untouchedSocket,
        env: {
          ...ctx.env,
          STAR_MANAGED: "1",
          STAR_MANAGED_CALLER_TOKEN: authEnv.STAR_MANAGED_CALLER_TOKEN,
          STAR_MANAGED_NESTED_DISPATCH: "1",
        },
      });
      await assert.rejects(
        () => stoppedManagedClient.doctor({ refresh: false }),
        (err) =>
          isStarClientError(err) &&
          err.category === "managed_forbidden" &&
          err.code === "MANAGED_RECURSION_FORBIDDEN",
      );
      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedSocket), false);

      await closeAllOpenSessions(client);
    });
  });
});
