import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createStarClient,
  isStarClientError,
  StarClientError,
} from "@star/star";
import { createStarClient as createStarClientFromSubpath } from "@star/star/client";

import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function parseStructuredData<T>(stdout: string): {
  readonly schemaVersion: string;
  readonly command: string;
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
} {
  return JSON.parse(stdout) as {
    readonly schemaVersion: string;
    readonly command: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: T;
  };
}

function parseStructuredFailure(stderr: string): {
  readonly schemaVersion: string;
  readonly command: string;
  readonly kind: string;
  readonly variant: string;
  readonly data: {
    readonly code?: string;
    readonly message: string;
    readonly id?: string;
  };
} {
  return JSON.parse(stderr) as {
    readonly schemaVersion: string;
    readonly command: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: {
      readonly code?: string;
      readonly message: string;
      readonly id?: string;
    };
  };
}

void describe("S1 @star/star/client SDK session queries and CLI parity", () => {
  void it(
    "blocks STAR_MANAGED callers synchronously at SDK construction and on every method call without side effects",
    { timeout: 30_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-sdk-managed-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "ssm-"));
      t.after(() => {
        rmSync(rootDir, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const stateDir = path.join(rootDir, "state");
      const worktreesDir = path.join(rootDir, "worktrees");
      const socketPath = path.join(sockDir, "d.sock");

      assert.equal(createStarClient, createStarClientFromSubpath);

      // 1. Constructor throws synchronously when env marks STAR_MANAGED.
      for (const managedVal of ["1", "true", " TRUE "]) {
        assert.throws(
          () =>
            createStarClientFromSubpath({
              env: { STAR_MANAGED: managedVal },
              stateDir,
              worktreesDir,
              socketPath,
            }),
          (err: unknown) =>
            err instanceof StarClientError &&
            isStarClientError(err) &&
            err.category === "managed_forbidden" &&
            err.code === "MANAGED_RECURSION_FORBIDDEN",
        );
      }

      // 2. Dynamic mutation of process.env.STAR_MANAGED after construction blocks every SDK method.
      const prevManaged = process.env.STAR_MANAGED;
      delete process.env.STAR_MANAGED;
      try {
        const dynamicClient = createStarClientFromSubpath({
          stateDir,
          worktreesDir,
          socketPath,
          cwd: rootDir,
        });
        process.env.STAR_MANAGED = "1";

        await assert.rejects(
          () => dynamicClient.listSessions(),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "managed_forbidden" &&
            err.code === "MANAGED_RECURSION_FORBIDDEN",
        );
        await assert.rejects(
          () => dynamicClient.getSessionStatus({ sessionId: "ses_1" }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "managed_forbidden",
        );
        await assert.rejects(
          () => dynamicClient.getTurnStatus({ turnId: "trn_1" }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "managed_forbidden",
        );
        await assert.rejects(
          () => dynamicClient.getStatus({ id: "ses_1" }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "managed_forbidden",
        );
      } finally {
        if (prevManaged === undefined) {
          delete process.env.STAR_MANAGED;
        } else {
          process.env.STAR_MANAGED = prevManaged;
        }
      }

      assert.equal(existsSync(stateDir), false);
      assert.equal(existsSync(worktreesDir), false);
      assert.equal(existsSync(socketPath), false);
    },
  );

  void it(
    "supports empty sessions, derived summaries, historical closed/aborted turns, repo scoping, mutual exclusion, and invalid cwd rejection in both SDK and CLI",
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
              matchPrompt: "turn-ok",
              resultText: "HISTORICAL_TURN_OK",
            },
            {
              matchPrompt: "turn-fail",
              failTurn: {
                rpcCode: -32603,
                message: "boom on second turn",
              },
            },
            {
              matchPrompt: "turn-hang",
              hangUntilInterrupt: true,
              interruptDelayMs: 30,
            },
          ],
        });

        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });

        // 1. Valid empty repo returns empty array cleanly (NOT an error).
        const emptyListSdk = await sdk.listSessions();
        assert.deepStrictEqual(emptyListSdk.items, []);

        const emptyListCli = await runSourceCliCommand({
          args: ["list", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyListCli.exitCode, 0);
        assert.equal(emptyListCli.stdout.trim(), "No matching agent sessions.");

        // 2. Mutual exclusion: `--all-repos --cwd` and `--all --cwd` exit 2 in CLI and throw invalid_argument in SDK.
        for (const args of [
          ["list", "--all-repos", "--cwd", envCtx.repoDir],
          ["list", "--all", "--cwd", envCtx.repoDir],
        ]) {
          const conflictCli = await runSourceCliCommand({
            args,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            conflictCli.exitCode,
            2,
            `Expected exitCode=2 for ${args.join(" ")}`,
          );
        }

        await assert.rejects(
          () => sdk.listSessions({ cwd: envCtx.repoDir, allRepos: true }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "CONFLICTING_OPTIONS",
        );

        // 3. Invalid explicit cwd rejects cleanly without falling back to daemon cwd.
        const missingDir = path.join(envCtx.rootDir, "nonexistent-dir");
        const notADirFile = path.join(envCtx.rootDir, "plain-file.txt");
        writeFileSync(notADirFile, "not a directory", "utf8");

        for (const badCwd of [missingDir, notADirFile]) {
          await assert.rejects(
            () => sdk.listSessions({ cwd: badCwd }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_CWD",
          );

          const badCwdCli = await runSourceCliCommand({
            args: ["list", "--cwd", badCwd],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(badCwdCli.exitCode, 1);
          assert.equal(badCwdCli.stdout, "");
          const fail = parseStructuredFailure(badCwdCli.stderr);
          assert.equal(fail.data.code, "INVALID_CWD");
        }

        // 4. Create unstarted session (`created`), multi-turn session (`idle` -> `failed` -> `closed`), and aborted session (`aborted`).
        const createRes = await runSourceCliCommand({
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
        assert.equal(createRes.exitCode, 0, createRes.stderr);
        const createdSid = parseStructuredData<{ readonly sessionId: string }>(
          createRes.stdout,
        ).data.sessionId;

        const createdStatusSdk = await sdk.getSessionStatus({
          sessionId: createdSid,
        });
        assert.equal(createdStatusSdk.session.summaryStatus, "created");
        assert.equal(createdStatusSdk.session.turnCount, 0);
        assert.equal(createdStatusSdk.latestTurn, undefined);
        assert.equal(createdStatusSdk.workspaceScope, "session");
        assert.equal(createdStatusSdk.archiveSync?.scope, "session");

        const createdStatusCli = await runSourceCliCommand({
          args: ["status", createdSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(createdStatusCli.exitCode, 0);
        assert.deepStrictEqual(
          parseStructuredData(createdStatusCli.stdout).data,
          createdStatusSdk,
        );

        // Multi-turn session in a second repo: turn 1 succeeds (`idle`), turn 2 fails (`failed`), then close (`closed`).
        const secondRepo = path.join(envCtx.rootDir, "second-repo");
        mkdirSync(secondRepo, { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: secondRepo });

        const multiCreate = await runSourceCliCommand({
          args: [
            "create",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "--cwd",
            secondRepo,
          ],
          cwd: secondRepo,
          env: envCtx.env,
        });
        assert.equal(multiCreate.exitCode, 0);
        const multiSid = parseStructuredData<{ readonly sessionId: string }>(
          multiCreate.stdout,
        ).data.sessionId;

        const t1Send = await runSourceCliCommand({
          args: ["send", multiSid, "-p", "turn-ok"],
          cwd: secondRepo,
          env: envCtx.env,
        });
        assert.equal(t1Send.exitCode, 0, t1Send.stderr);
        const t1Id = parseStructuredData<{ readonly turnId: string }>(
          t1Send.stdout,
        ).data.turnId;

        const idleStatus = await sdk.getSessionStatus({ sessionId: multiSid });
        assert.equal(idleStatus.session.summaryStatus, "idle");

        const t2Send = await runSourceCliCommand({
          args: ["send", multiSid, "-p", "turn-fail"],
          cwd: secondRepo,
          env: envCtx.env,
        });
        assert.equal(t2Send.exitCode, 1);

        const failedStatus = await sdk.getSessionStatus({
          sessionId: multiSid,
        });
        assert.equal(failedStatus.session.summaryStatus, "failed");
        assert.equal(failedStatus.latestTurn?.status, "failed");

        const closeMulti = await runSourceCliCommand({
          args: ["close", multiSid],
          cwd: secondRepo,
          env: envCtx.env,
        });
        assert.equal(closeMulti.exitCode, 0);

        // Closed session status reports `closed`, while querying earlier successful turn returns `completed` + historical resultText.
        const closedSessionStatus = await sdk.getSessionStatus({
          sessionId: multiSid,
        });
        assert.equal(closedSessionStatus.session.summaryStatus, "closed");
        assert.equal(closedSessionStatus.latestTurn?.status, "failed");

        const historicalTurnSdk = await sdk.getTurnStatus({ turnId: t1Id });
        assert.equal(historicalTurnSdk.session.summaryStatus, "closed");
        assert.equal(historicalTurnSdk.workspaceScope, "session");
        assert.equal(historicalTurnSdk.turn.status, "completed");
        assert.equal(historicalTurnSdk.turn.resultText, "HISTORICAL_TURN_OK");

        const historicalTurnCli = await runSourceCliCommand({
          args: ["status", t1Id],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(historicalTurnCli.exitCode, 0);
        assert.deepStrictEqual(
          parseStructuredData(historicalTurnCli.stdout).data,
          historicalTurnSdk,
        );

        const historicalTurnText = await runSourceCliCommand({
          args: ["status", t1Id, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(historicalTurnText.exitCode, 0);
        assert.ok(
          historicalTurnText.stdout.includes("SessionWorkspace (session)"),
        );
        assert.ok(historicalTurnText.stdout.includes("HISTORICAL_TURN_OK"));

        // Force-closed session (`kill`) produces `aborted` summaryStatus.
        const abortInvoke = await runSourceCliCommand({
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
        assert.equal(abortInvoke.exitCode, 0);
        const abortSid = parseStructuredData<{ readonly sessionId: string }>(
          abortInvoke.stdout,
        ).data.sessionId;
        const killRes = await runSourceCliCommand({
          args: ["kill", abortSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(killRes.exitCode, 0, killRes.stderr);
        const abortedStatus = await sdk.getSessionStatus({
          sessionId: abortSid,
        });
        assert.equal(abortedStatus.session.summaryStatus, "aborted");

        // 5. List scoping parity: repoDir vs allRepos vs includeClosed / `--all`.
        const repoOpenCli = await runSourceCliCommand({
          args: ["list"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(repoOpenCli.exitCode, 0);
        const repoOpenSdk = await sdk.listSessions();
        assert.deepStrictEqual(
          parseStructuredData(repoOpenCli.stdout).data,
          repoOpenSdk,
        );
        assert.deepStrictEqual(
          repoOpenSdk.items.map((s) => s.sessionId),
          [createdSid],
        );

        const allCli = await runSourceCliCommand({
          args: ["list", "--all"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(allCli.exitCode, 0);
        const allSdk = await sdk.listSessions({
          allRepos: true,
          includeClosed: true,
        });
        assert.deepStrictEqual(parseStructuredData(allCli.stdout).data, allSdk);
        assert.equal(allSdk.items.length, 3);

        // Clean up created open session.
        const closeCreated = await runSourceCliCommand({
          args: ["close", createdSid],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(closeCreated.exitCode, 0);
      });
    },
  );

  void it(
    "classifies not_found, invalid_response, transport_failed, and aborted without masking errors as empty lists or notFound",
    { timeout: 30_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-sdk-errors-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "sse-"));
      const socketPath = path.join(sockDir, "mock.sock");

      let mode:
        | "not_found"
        | "non_json_500"
        | "bad_schema_200"
        | "drop_connection"
        | "slow" = "not_found";

      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://star.local");
        if (url.pathname === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              pid: process.pid,
              nodeId: "mock-node",
            }),
          );
          return;
        }
        if (mode === "not_found") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              code: "SESSION_NOT_FOUND",
              message: "Session missing",
            }),
          );
          return;
        }
        if (mode === "non_json_500") {
          res.writeHead(500, { "content-type": "text/html" });
          res.end("<html><body>500 Internal Server Error</body></html>");
          return;
        }
        if (mode === "bad_schema_200") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ unexpectedPayload: true }));
          return;
        }
        if (mode === "drop_connection") {
          res.socket?.destroy();
          return;
        }
        if (mode === "slow") {
          const timer = setTimeout(() => {
            if (!res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ items: [] }));
            }
          }, 5000);
          res.on("close", () => clearTimeout(timer));
        }
      });

      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => resolve());
      });

      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
          });
        } finally {
          rmSync(rootDir, { recursive: true, force: true });
          rmSync(sockDir, { recursive: true, force: true });
        }
      });

      const env: Record<string, string | undefined> = {
        ...process.env,
        STAR_STATE_DIR: path.join(rootDir, "state"),
        STAR_SOCKET_PATH: socketPath,
      };
      delete env.STAR_MANAGED;
      const sdk = createStarClientFromSubpath({ env, cwd: rootDir });

      // 1. 404 -> not_found in SDK and variant=notFound in CLI `status`.
      mode = "not_found";
      await assert.rejects(
        () => sdk.getStatus({ id: "ses_missing" }),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "not_found" &&
          err.status === 404,
      );
      const cliNotFound = await runSourceCliCommand({
        args: ["status", "ses_missing"],
        cwd: rootDir,
        env,
      });
      assert.equal(cliNotFound.exitCode, 1);
      assert.equal(
        parseStructuredFailure(cliNotFound.stderr).variant,
        "notFound",
      );

      // 2. 500 non-JSON -> invalid_response in SDK and exitCode=1 requestFailed (NEVER empty list or notFound!).
      mode = "non_json_500";
      await assert.rejects(
        () => sdk.listSessions({ allRepos: true }),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "invalid_response" &&
          err.status === 500,
      );
      await assert.rejects(
        () => sdk.getStatus({ id: "ses_missing" }),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "invalid_response" &&
          err.status === 500,
      );

      const cliList500 = await runSourceCliCommand({
        args: ["list", "--all"],
        cwd: rootDir,
        env,
      });
      assert.equal(cliList500.exitCode, 1);
      assert.equal(cliList500.stdout, "");
      assert.equal(
        parseStructuredFailure(cliList500.stderr).variant,
        "requestFailed",
      );

      const cliStatus500 = await runSourceCliCommand({
        args: ["status", "ses_missing"],
        cwd: rootDir,
        env,
      });
      assert.equal(cliStatus500.exitCode, 1);
      assert.equal(cliStatus500.stdout, "");
      assert.equal(
        parseStructuredFailure(cliStatus500.stderr).variant,
        "requestFailed",
      );

      // 3. 200 invalid schema -> invalid_response (never swallowed as empty list).
      mode = "bad_schema_200";
      await assert.rejects(
        () => sdk.listSessions({ allRepos: true }),
        (err: unknown) =>
          isStarClientError(err) && err.category === "invalid_response",
      );
      await assert.rejects(
        () => sdk.getSessionStatus({ sessionId: "ses_1" }),
        (err: unknown) =>
          isStarClientError(err) && err.category === "invalid_response",
      );

      // 4. Dropped connection -> transport_failed.
      mode = "drop_connection";
      await assert.rejects(
        () => sdk.listSessions({ allRepos: true }),
        (err: unknown) =>
          isStarClientError(err) && err.category === "transport_failed",
      );

      // 5. Caller AbortSignal -> aborted.
      mode = "slow";
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort("cancel-query"), 40);
      try {
        await assert.rejects(
          () =>
            sdk.listSessions({ allRepos: true }, { signal: controller.signal }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "aborted",
        );
      } finally {
        clearTimeout(timer);
      }
    },
  );
});
