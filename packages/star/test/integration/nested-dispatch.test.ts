import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { createIpcFetch } from "../../src/rpc/ipc-fetch.ts";
import {
  MANAGED_CALLER_HEADER,
  MANAGED_NATIVE_SESSION_ID_HEADER,
  MANAGED_TOKEN_HEADER,
  MANAGED_WORKER_TOKEN_HEADER,
} from "../../src/shared/env.ts";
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
        env: options.env as NodeJS.ProcessEnv,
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

        assert.equal(unauthRes.hasCallerToken, false);
        assert.equal(unauthRes.hasSessionIdEnv, false);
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

  void it("enforces opposite authorizations on a single shared worker and directory using per-session native env identity", async (t) => {
    await withIsolatedTestEnv(t, {}, async (ctx) => {
      const envLogPath = path.join(ctx.rootDir, "out", "env-log.jsonl");
      const authInvokeOut = path.join(ctx.rootDir, "out", "shared-auth.json");
      const unauthStatusOut = path.join(
        ctx.rootDir,
        "out",
        "shared-unauth-status.json",
      );
      const unauthInvokeOut = path.join(
        ctx.rootDir,
        "out",
        "shared-unauth-invoke.json",
      );
      const unauthWaitOut = path.join(
        ctx.rootDir,
        "out",
        "shared-unauth-wait.json",
      );
      const unauthInterruptOut = path.join(
        ctx.rootDir,
        "out",
        "shared-unauth-interrupt.json",
      );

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
        perSessionEnvIdentity: true,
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
            matchPrompt: "SHARED_AUTH",
            resultText: "shared-auth-done",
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
                  "SHARED_CHILD",
                  "--detach",
                ],
                injectNativeSessionEnv: true,
                outputFile: authInvokeOut,
              },
            ],
          },
          {
            matchPrompt: "SHARED_UNAUTH",
            resultText: "shared-unauth-done",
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
                injectNativeSessionEnv: true,
                outputFile: unauthStatusOut,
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
                injectNativeSessionEnv: true,
                outputFile: unauthInvokeOut,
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
                injectNativeSessionEnv: true,
                outputFile: unauthWaitOut,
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
                injectNativeSessionEnv: true,
                outputFile: unauthInterruptOut,
              },
            ],
          },
          {
            matchPrompt: "SHARED_CHILD",
            resultText: "shared-child-done",
          },
        ],
      });

      // Probe first so the adapter learns perSessionEnvIdentity capability before first worker spawn.
      await client.listModels({
        cwd: ctx.repoDir,
        refresh: true,
        harness: "mcode",
      });

      const authRes = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "SHARED_AUTH",
        allowNestedDispatch: true,
      });
      assert.equal(authRes.turn.status, "completed");

      const unauthRes = await client.invokeAndWait({
        harness: "mcode",
        model: "acme/shared-model",
        workspace: "inherit",
        cwd: ctx.repoDir,
        prompt: "SHARED_UNAUTH",
      });
      assert.equal(unauthRes.turn.status, "completed");

      const authCmd = readCapturedResult(authInvokeOut);
      const unauthStatusCmd = readCapturedResult(unauthStatusOut);
      const unauthInvokeCmd = readCapturedResult(unauthInvokeOut);
      const unauthWaitCmd = readCapturedResult(unauthWaitOut);
      const unauthInterruptCmd = readCapturedResult(unauthInterruptOut);

      // Confirm both opposite-authorization sessions shared the EXACT SAME worker PID and zero session tokens were injected!
      assert.equal(authCmd.workerPid, unauthStatusCmd.workerPid);
      assert.equal(authCmd.hasCallerToken, false);
      assert.equal(authCmd.hasSessionIdEnv, false);
      assert.equal(authCmd.hasNestedHintEnv, false);
      assert.equal(authCmd.hasWorkerToken, true);

      assert.equal(authCmd.status, 0, authCmd.stderr);
      const spawnedChild = parseJson<{
        readonly data: {
          readonly sessionId: string;
          readonly allowNestedDispatch: boolean;
          readonly dispatchOrigin?: {
            readonly sessionId: string;
            readonly turnId?: string;
          };
        };
      }>(authCmd.stdout).data;
      assert.equal(spawnedChild.allowNestedDispatch, false);
      assert.deepStrictEqual(spawnedChild.dispatchOrigin, {
        sessionId: authRes.session.sessionId,
        turnId: authRes.turn.turnId,
      });

      for (const denied of [
        unauthStatusCmd,
        unauthInvokeCmd,
        unauthWaitCmd,
        unauthInterruptCmd,
      ]) {
        assert.equal(denied.status, 1);
        assert.equal(
          parseJson<{ readonly data: { readonly code: string } }>(denied.stderr)
            .data.code,
          "MANAGED_RECURSION_FORBIDDEN",
        );
      }

      // Single-session fallback must be permanently disabled once 2 sessions shared the worker.
      const envEntries = readEnvLog(envLogPath);
      const sharedWorkerEnv = envEntries.find(
        (entry) => entry.pid === authCmd.workerPid,
      )?.env;
      assert.ok(sharedWorkerEnv?.STAR_MANAGED_WORKER_TOKEN);

      const ipcFetch = createIpcFetch(ctx.socketPath);
      const originWithoutNative = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_WORKER_TOKEN_HEADER]:
              sharedWorkerEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(originWithoutNative.status, 200);
      assert.deepStrictEqual(await originWithoutNative.json(), {
        resolved: false,
      });

      // resolve-write-origin must reject external sessionId in query or body.
      const badQuery = await ipcFetch(
        `http://star.local/v1/managed/resolve-write-origin?sessionId=${authRes.session.sessionId}`,
        { method: "POST" },
      );
      assert.equal(badQuery.status, 400);

      const badBody = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionId: authRes.session.sessionId }),
        },
      );
      assert.equal(badBody.status, 400);

      // Unknown nativeSessionId on the shared worker must be rejected with 403.
      const unknownNative = await ipcFetch(
        "http://star.local/v1/sessions?allRepos=true",
        {
          method: "GET",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_WORKER_TOKEN_HEADER]:
              sharedWorkerEnv.STAR_MANAGED_WORKER_TOKEN,
            [MANAGED_NATIVE_SESSION_ID_HEADER]: "nat_does_not_exist",
          },
        },
      );
      assert.equal(unknownNative.status, 403);
      assert.equal(
        ((await unknownNative.json()) as { readonly code: string }).code,
        "MANAGED_RECURSION_FORBIDDEN",
      );

      // Wait for spawnedChild to settle so teardown sees clean processes.
      await client.waitForTurns({
        ids: [spawnedChild.sessionId],
        mode: "all",
      });
      await closeAllOpenSessions(client);
    });
  });

  void it("allows dispatch with omitted turnId when authorized session has no active turn, and restricts single-session fallback strictly to write-origin", async (t) => {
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
        (entry) => entry.env.STAR_MANAGED_CALLER_TOKEN !== undefined,
      )?.env;
      const unauthEnv = envEntries.find(
        (entry) =>
          entry.env.STAR_MANAGED_CALLER_TOKEN === undefined &&
          entry.env.STAR_MANAGED_WORKER_TOKEN !== undefined,
      )?.env;
      assert.ok(authEnv?.STAR_MANAGED_CALLER_TOKEN);
      assert.ok(unauthEnv?.STAR_MANAGED_WORKER_TOKEN);

      // Single-session unauthorized worker resolves write-origin ONLY (while only 1 session has ever attached).
      const ipcFetch = createIpcFetch(ctx.socketPath);
      const writeOriginRes = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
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

      const listDenied = await ipcFetch(
        "http://star.local/v1/sessions?allRepos=true",
        {
          method: "GET",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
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

      // Once the second default-off session reuses the shared worker, single-session fallback is permanently disabled.
      const writeOriginAfterReuse = await ipcFetch(
        "http://star.local/v1/managed/resolve-write-origin",
        {
          method: "POST",
          headers: {
            [MANAGED_CALLER_HEADER]: "1",
            [MANAGED_WORKER_TOKEN_HEADER]: unauthEnv.STAR_MANAGED_WORKER_TOKEN,
          },
        },
      );
      assert.equal(writeOriginAfterReuse.status, 200);
      assert.deepStrictEqual(await writeOriginAfterReuse.json(), {
        resolved: false,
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
        (entry) => entry.env.STAR_MANAGED_CALLER_TOKEN !== undefined,
      )?.env;
      const unauthEnv = envEntries.find(
        (entry) =>
          entry.env.STAR_MANAGED_CALLER_TOKEN === undefined &&
          entry.env.STAR_MANAGED_WORKER_TOKEN !== undefined,
      )?.env;
      assert.ok(authEnv?.STAR_MANAGED_CALLER_TOKEN);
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
      const stoppedManagedClient = createStarClient({
        cwd: ctx.repoDir,
        stateDir: untouchedStateDir,
        socketPath: untouchedSocket,
        env: {
          ...ctx.env,
          STAR_MANAGED: "1",
          STAR_MANAGED_CALLER_TOKEN: authEnv.STAR_MANAGED_CALLER_TOKEN,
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
