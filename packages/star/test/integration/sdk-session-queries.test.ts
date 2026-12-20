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
} from "@boringparts/star";
import { createStarClient as createStarClientFromSubpath } from "@boringparts/star/client";
import {
  LOCAL_IPC_PROTOCOL_VERSION,
  turnsPageResponseSchema,
} from "@star/protocol";
import { z } from "zod";

import { resolveStarPaths } from "../../src/shared/paths.ts";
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

void describe("@boringparts/star/client SDK session queries and CLI parity", () => {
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

      const mockStateDir = path.join(rootDir, "state");
      const mockStateHash = resolveStarPaths(
        { STAR_STATE_DIR: mockStateDir, STAR_SOCKET_PATH: socketPath },
        rootDir,
      ).stateDirRealpathHash;

      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://star.local");
        if (url.pathname === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
              pid: process.pid,
              nodeId: "mock-node",
              daemonInstanceId: "dmn_mock_err",
              stateDirRealpathHash: mockStateHash,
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

  void it(
    "rejects dot-segment identifiers '.' and '..' before daemon connection/auto-start while preserving --schema JSON Schema export",
    { timeout: 30_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-sdk-dot-seg-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "sds-"));
      const untouchedStateDir = path.join(rootDir, "untouched-state");
      const untouchedWorktreesDir = path.join(rootDir, "untouched-worktrees");
      const untouchedSocket = path.join(sockDir, "u.sock");
      const trapSocket = path.join(sockDir, "t.sock");
      const trapStateDir = path.join(rootDir, "trap-state");
      const trapStateHash = resolveStarPaths(
        { STAR_STATE_DIR: trapStateDir, STAR_SOCKET_PATH: trapSocket },
        rootDir,
      ).stateDirRealpathHash;
      const seenRequests: string[] = [];

      const trapServer = http.createServer((req, res) => {
        seenRequests.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
        const reqPath = new URL(req.url ?? "/", "http://star.local").pathname;
        if (reqPath === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
              pid: process.pid,
              nodeId: "trap-node",
              daemonInstanceId: "dmn_trap",
              stateDirRealpathHash: trapStateHash,
            }),
          );
          return;
        }
        if (reqPath === "/v1/sessions/status") {
          // Simulate hitting `/v1/sessions/./status` folding to `/v1/sessions/status`.
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              unexpectedRouteHit: "/v1/sessions/status",
            }),
          );
          return;
        }
        // Simulate `/v1/sessions/../status` folding to `/v1/status` (non-JSON 404).
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("404 Not Found");
      });

      await new Promise<void>((resolve, reject) => {
        trapServer.once("error", reject);
        trapServer.listen(trapSocket, () => resolve());
      });

      t.after(async () => {
        try {
          await new Promise<void>((resolve) => {
            trapServer.close(() => resolve());
            trapServer.closeAllConnections();
          });
        } finally {
          rmSync(rootDir, { recursive: true, force: true });
          rmSync(sockDir, { recursive: true, force: true });
        }
      });

      const baseEnv: Record<string, string | undefined> = {
        ...process.env,
      };
      delete baseEnv.STAR_MANAGED;

      const untouchedEnv: Record<string, string | undefined> = {
        ...baseEnv,
        STAR_STATE_DIR: untouchedStateDir,
        STAR_WORKTREES_DIR: untouchedWorktreesDir,
        STAR_SOCKET_PATH: untouchedSocket,
      };
      const trapEnv: Record<string, string | undefined> = {
        ...baseEnv,
        STAR_STATE_DIR: path.join(rootDir, "trap-state"),
        STAR_WORKTREES_DIR: path.join(rootDir, "trap-worktrees"),
        STAR_SOCKET_PATH: trapSocket,
      };

      const untouchedSdk = createStarClientFromSubpath({
        env: untouchedEnv,
        cwd: rootDir,
      });
      const trapSdk = createStarClientFromSubpath({
        env: trapEnv,
        cwd: rootDir,
      });

      for (const badId of [".", ".."]) {
        for (const sdk of [untouchedSdk, trapSdk]) {
          await assert.rejects(
            () => sdk.getStatus({ id: badId }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_ARGUMENT",
          );
          await assert.rejects(
            () => sdk.getSessionStatus({ sessionId: badId }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_ARGUMENT",
          );
          await assert.rejects(
            () => sdk.getTurnStatus({ turnId: badId }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_ARGUMENT",
          );
        }

        for (const env of [untouchedEnv, trapEnv]) {
          const statusCli = await runSourceCliCommand({
            args: ["status", badId],
            cwd: rootDir,
            env,
          });
          assert.equal(statusCli.exitCode, 2);
          assert.equal(statusCli.stdout, "");
          assert.partialDeepStrictEqual(JSON.parse(statusCli.stderr), {
            schemaVersion: "3",
            kind: "usageFailure",
          });

          const statusTextCli = await runSourceCliCommand({
            args: ["status", badId, "--output", "text"],
            cwd: rootDir,
            env,
          });
          assert.equal(statusTextCli.exitCode, 2);
          assert.equal(statusTextCli.stdout, "");
          assert.notEqual(statusTextCli.stderr.trim(), "");
        }
      }

      // Zero daemon auto-start, filesystem side effects, or IPC traffic occurred.
      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedWorktreesDir), false);
      assert.equal(existsSync(untouchedSocket), false);
      assert.deepStrictEqual(seenRequests, []);

      // Contract discovery `--schema` & JSON Schema compilation still succeed cleanly.
      const rootSchema = await runSourceCliCommand({
        args: ["--schema"],
        cwd: rootDir,
        env: untouchedEnv,
      });
      assert.equal(rootSchema.exitCode, 0);
      assert.partialDeepStrictEqual(JSON.parse(rootSchema.stdout), {
        kind: "directory",
      });

      const statusInputSchemaRes = await runSourceCliCommand({
        args: ["status", "--schema=input"],
        cwd: rootDir,
        env: untouchedEnv,
      });
      assert.equal(statusInputSchemaRes.exitCode, 0);
      const statusInputDoc = z
        .object({
          kind: z.literal("input"),
          input: z.object({
            inputSchema: z.object({
              properties: z.object({
                id: z.object({
                  type: z.literal("string"),
                  pattern: z.string(),
                }),
              }),
            }),
          }),
        })
        .parse(JSON.parse(statusInputSchemaRes.stdout));
      const compiledPattern = new RegExp(
        statusInputDoc.input.inputSchema.properties.id.pattern,
        "u",
      );
      assert.equal(compiledPattern.test("."), false);
      assert.equal(compiledPattern.test(".."), false);
      assert.equal(compiledPattern.test("ses_1"), true);
      assert.equal(compiledPattern.test(".hidden"), true);
      assert.equal(compiledPattern.test("..two"), true);
    },
  );

  void it(
    "skips process.cwd() for listSessions({ allRepos: true }) and wraps missing process.cwd() ENOENT as invalid_argument",
    { timeout: 30_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-sdk-cwd-gone-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "scg-"));
      const socketPath = path.join(sockDir, "d.sock");
      const existingRepoDir = path.join(rootDir, "existing-repo");
      const doomedCwd = path.join(rootDir, "doomed-cwd");
      mkdirSync(existingRepoDir, { recursive: true });
      mkdirSync(doomedCwd, { recursive: true });

      const cwdTestStateDir = path.join(rootDir, "state");
      const cwdTestStateHash = resolveStarPaths(
        { STAR_STATE_DIR: cwdTestStateDir, STAR_SOCKET_PATH: socketPath },
        rootDir,
      ).stateDirRealpathHash;

      const seenListUrls: string[] = [];
      const server = http.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://star.local");
        if (url.pathname === "/healthz") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
              pid: process.pid,
              nodeId: "cwd-test-node",
              daemonInstanceId: "dmn_cwd_test",
              stateDirRealpathHash: cwdTestStateHash,
            }),
          );
          return;
        }
        if (url.pathname === "/v1/sessions") {
          seenListUrls.push(req.url ?? "/v1/sessions");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: "NOT_FOUND", message: "Not found" }));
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

      const sdk = createStarClientFromSubpath({ env });
      const originalCwd = process.cwd();
      process.chdir(doomedCwd);
      rmSync(doomedCwd, { recursive: true, force: true });
      try {
        // 1. Cross-repo query succeeds without touching process.cwd().
        const allReposRes = await sdk.listSessions({ allRepos: true });
        assert.deepStrictEqual(allReposRes.items, []);
        assert.equal(seenListUrls.length, 1);
        const allReposQuery = new URL(seenListUrls[0]!, "http://star.local")
          .searchParams;
        assert.equal(allReposQuery.get("allRepos"), "true");
        assert.equal(allReposQuery.get("cwd"), null);

        // 2. Explicit absolute cwd also succeeds without touching process.cwd().
        const explicitRes = await sdk.listSessions({ cwd: existingRepoDir });
        assert.deepStrictEqual(explicitRes.items, []);
        assert.equal(seenListUrls.length, 2);
        assert.equal(
          new URL(seenListUrls[1]!, "http://star.local").searchParams.get(
            "cwd",
          ),
          existingRepoDir,
        );

        // 3. Default repo-scoped query in deleted cwd wraps ENOENT as StarClientError(invalid_argument).
        await assert.rejects(
          () => sdk.listSessions(),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_CWD",
        );
        assert.equal(seenListUrls.length, 2);
      } finally {
        process.chdir(originalCwd);
      }
    },
  );

  void it(
    "exposes list --harness, --status, --limit, --cursor contracts and rejects invalid filters, limits, and cursors",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const listInputSchemaRes = await runSourceCliCommand({
          args: ["list", "--schema=input"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(listInputSchemaRes.exitCode, 0, listInputSchemaRes.stderr);
        const listSchemaDoc = z
          .object({
            input: z.object({
              inputSchema: z.object({
                properties: z.object({
                  harness: z.object({ type: z.string() }),
                  status: z.object({
                    type: z.string(),
                    enum: z.array(z.string()),
                  }),
                  limit: z.object({ type: z.string() }),
                  cursor: z.object({ type: z.string() }),
                }),
              }),
            }),
          })
          .parse(JSON.parse(listInputSchemaRes.stdout));
        assert.deepStrictEqual(
          listSchemaDoc.input.inputSchema.properties.status.enum,
          [
            "created",
            "running",
            "stopping",
            "unknown",
            "idle",
            "interrupted",
            "failed",
            "lost",
            "closed",
            "aborted",
          ],
        );

        const usageFailureSchema = z.object({
          schemaVersion: z.string(),
          kind: z.string(),
        });

        // Usage failures (exit code 2) for turn-only status, invalid limits, and empty harness/cursor.
        for (const badArgs of [
          ["list", "--status", "completed"],
          ["list", "--status", "active"],
          ["list", "--limit", "0"],
          ["list", "--limit", "-1"],
          ["list", "--limit", "abc"],
          ["list", "--harness", ""],
          ["list", "--cursor", ""],
        ]) {
          const badCli = await runSourceCliCommand({
            args: badArgs,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            badCli.exitCode,
            2,
            `Expected exitCode=2 for ${JSON.stringify(badArgs)}, stderr=${badCli.stderr}`,
          );
          assert.equal(badCli.stdout, "");
          const usageDoc = usageFailureSchema.parse(JSON.parse(badCli.stderr));
          assert.equal(usageDoc.schemaVersion, "3");
          assert.equal(usageDoc.kind, "usageFailure");
        }

        // Limit above 1000 is rejected by SDK/domain validation (exit code 1, INVALID_ARGUMENT).
        const overMaxCli = await runSourceCliCommand({
          args: ["list", "--limit", "1001"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(overMaxCli.exitCode, 1, overMaxCli.stderr);
        assert.equal(overMaxCli.stdout, "");
        const overMaxFailure = parseStructuredFailure(overMaxCli.stderr);
        assert.equal(overMaxFailure.variant, "rejected");
        assert.equal(overMaxFailure.data.code, "INVALID_ARGUMENT");

        // Invalid pagination cursor fails cleanly (exit code 1, INVALID_CURSOR).
        const badCursorCli = await runSourceCliCommand({
          args: ["list", "--cursor", "not-a-valid-cursor"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(badCursorCli.exitCode, 1, badCursorCli.stderr);
        assert.equal(badCursorCli.stdout, "");
        const badCursorFailure = parseStructuredFailure(badCursorCli.stderr);
        assert.equal(badCursorFailure.variant, "rejected");
        assert.equal(badCursorFailure.data.code, "INVALID_CURSOR");

        // Under --output text, usage errors still write structured v3 usageFailure (exit 2),
        // while domain/cursor errors format text failures (exit 1).
        const textUsageFail = await runSourceCliCommand({
          args: ["list", "--output", "text", "--status", "completed"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(textUsageFail.exitCode, 2);
        assert.equal(textUsageFail.stdout, "");
        assert.equal(
          usageFailureSchema.parse(JSON.parse(textUsageFail.stderr)).kind,
          "usageFailure",
        );

        const textCursorFail = await runSourceCliCommand({
          args: ["list", "--output", "text", "--cursor", "not-a-valid-cursor"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(textCursorFail.exitCode, 1);
        assert.equal(textCursorFail.stdout, "");
        assert.match(textCursorFail.stderr, /\[INVALID_CURSOR\]/u);

        // SDK invalid arguments & invalid cursor.
        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        for (const badInput of [
          { limit: 0 },
          { limit: -1 },
          { limit: 1001 },
          { limit: 1.5 },
          { harness: "" },
          { harness: "   " },
          { cursor: "" },
          { cursor: "   " },
        ]) {
          await assert.rejects(
            () => sdk.listSessions(badInput),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_ARGUMENT",
          );
        }

        await assert.rejects(
          // @ts-expect-error turn-only status "completed" must also fail runtime validation if bypassed in JS
          () => sdk.listSessions({ status: "completed" }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_ARGUMENT",
        );

        await assert.rejects(
          () => sdk.listSessions({ cursor: "not-a-valid-cursor" }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "invalid_argument" &&
            err.code === "INVALID_CURSOR",
        );
      });
    },
  );

  void it(
    "filters sessions across harnesses, directories, and statuses before pagination, auto-reveals closed/aborted, and paginates >50 sessions without gaps or duplicates",
    { timeout: 120_000 },
    async (t) => {
      await withIsolatedTestEnv(
        t,
        {
          installMcode: true,
          installAgy: true,
          fakeConfig: {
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
              { matchPrompt: "turn-ok", resultText: "TURN_OK" },
              {
                matchPrompt: "turn-fail",
                failTurn: { rpcCode: 500, message: "simulated fail" },
              },
              {
                matchPrompt: "turn-hang",
                hangUntilInterrupt: true,
                interruptDelayMs: 25,
              },
            ],
          },
        },
        async (envCtx) => {
          const secondRepo = path.join(envCtx.rootDir, "second-repo");
          mkdirSync(secondRepo, { recursive: true });
          execFileSync("git", ["init", "-q"], { cwd: secondRepo });

          const sdk = createStarClientFromSubpath({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });

          // 1. mcode in repoDir: created, idle (x2), failed, closed (after completed turn), aborted
          const mcodeCreated = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          });
          const mcodeIdle1 = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-ok",
          });
          const mcodeIdle2 = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-ok",
          });
          const mcodeFailed = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-fail",
          });
          assert.equal(mcodeFailed.turn.status, "failed");

          const mcodeClosedInv = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-ok",
          });
          await sdk.closeSession({
            sessionId: mcodeClosedInv.session.sessionId,
          });

          const mcodeAbortedInv = await sdk.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-hang",
          });
          const killRes = await runSourceCliCommand({
            args: ["kill", mcodeAbortedInv.session.sessionId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(killRes.exitCode, 0, killRes.stderr);

          // 2. agy in repoDir: idle, closed (no turns), plus 45 created sessions (>50 total!)
          const agyIdle = await sdk.invokeAndWait({
            harness: "agy",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
            prompt: "turn-ok",
          });
          const agyClosedCreate = await sdk.createSession({
            harness: "agy",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: envCtx.repoDir,
          });
          await sdk.closeSession({
            sessionId: agyClosedCreate.session.sessionId,
          });

          const agyExtraIds: string[] = [];
          for (let i = 0; i < 45; i += 1) {
            const created = await sdk.createSession({
              harness: "agy",
              model: "acme/shared-model",
              workspace: "inherit",
              cwd: envCtx.repoDir,
            });
            agyExtraIds.push(created.session.sessionId);
          }

          // 3. mcode & agy in secondRepo: idle (mcode), closed (mcode), created (agy)
          const secondMcodeIdle = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: secondRepo,
            prompt: "turn-ok",
          });
          const secondMcodeClosed = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: secondRepo,
            prompt: "turn-ok",
          });
          await sdk.closeSession({
            sessionId: secondMcodeClosed.session.sessionId,
          });
          const secondAgyCreated = await sdk.createSession({
            harness: "agy",
            model: "acme/shared-model",
            workspace: "inherit",
            cwd: secondRepo,
          });

          const totalSessionsCount = 56; // 6 mcode repo + 47 agy repo + 3 secondRepo

          // Default page size is 50 across all sessions (`star list --all`).
          const defaultPage1Cli = await runSourceCliCommand({
            args: ["list", "--all"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(defaultPage1Cli.exitCode, 0, defaultPage1Cli.stderr);
          const defaultPage1 = parseStructuredData<{
            readonly items: readonly { readonly sessionId: string }[];
            readonly nextCursor?: string;
          }>(defaultPage1Cli.stdout).data;
          assert.equal(defaultPage1.items.length, 50);
          assert.ok(defaultPage1.nextCursor !== undefined);

          const defaultPage2Cli = await runSourceCliCommand({
            args: ["list", "--all", "--cursor", defaultPage1.nextCursor],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(defaultPage2Cli.exitCode, 0, defaultPage2Cli.stderr);
          const defaultPage2 = parseStructuredData<{
            readonly items: readonly { readonly sessionId: string }[];
            readonly nextCursor?: string;
          }>(defaultPage2Cli.stdout).data;
          assert.equal(defaultPage2.items.length, totalSessionsCount - 50);
          assert.equal(defaultPage2.nextCursor, undefined);

          const combinedAllIds = [
            ...defaultPage1.items.map((s) => s.sessionId),
            ...defaultPage2.items.map((s) => s.sessionId),
          ];
          assert.equal(new Set(combinedAllIds).size, totalSessionsCount);

          // Explicit `--status closed` and `--status aborted` MUST return closed/aborted sessions WITHOUT `--include-closed`.
          const closedRepoCli = await runSourceCliCommand({
            args: ["list", "--status", "closed"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closedRepoCli.exitCode, 0, closedRepoCli.stderr);
          const closedRepoIds = parseStructuredData<{
            readonly items: readonly {
              readonly sessionId: string;
              readonly summaryStatus: string;
              readonly latestTurnId?: string;
              readonly latestTurnStatus?: string;
            }[];
          }>(closedRepoCli.stdout).data.items;
          assert.deepStrictEqual(
            closedRepoIds.map((s) => s.sessionId),
            [
              agyClosedCreate.session.sessionId,
              mcodeClosedInv.session.sessionId,
            ],
          );
          assert.equal(closedRepoIds[0]?.summaryStatus, "closed");
          assert.equal(closedRepoIds[0]?.latestTurnStatus, undefined);
          assert.equal(closedRepoIds[1]?.summaryStatus, "closed");
          assert.equal(closedRepoIds[1]?.latestTurnStatus, "completed");

          const closedAllReposCli = await runSourceCliCommand({
            args: ["list", "--all-repos", "--status", "closed"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(closedAllReposCli.exitCode, 0, closedAllReposCli.stderr);
          assert.deepStrictEqual(
            parseStructuredData<{
              readonly items: readonly { readonly sessionId: string }[];
            }>(closedAllReposCli.stdout).data.items.map((s) => s.sessionId),
            [
              secondMcodeClosed.session.sessionId,
              agyClosedCreate.session.sessionId,
              mcodeClosedInv.session.sessionId,
            ],
          );

          const abortedCli = await runSourceCliCommand({
            args: ["list", "--status", "aborted"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(abortedCli.exitCode, 0, abortedCli.stderr);
          assert.deepStrictEqual(
            parseStructuredData<{
              readonly items: readonly { readonly sessionId: string }[];
            }>(abortedCli.stdout).data.items.map((s) => s.sessionId),
            [mcodeAbortedInv.session.sessionId],
          );

          // Default `star list` without `--include-closed`/`--all`/`--status closed|aborted` still hides closed/aborted.
          const defaultRepoIds = (
            await sdk.listSessions({ cwd: envCtx.repoDir, limit: 100 })
          ).items.map((s) => s.sessionId);
          assert.equal(
            defaultRepoIds.includes(mcodeClosedInv.session.sessionId),
            false,
          );
          assert.equal(
            defaultRepoIds.includes(agyClosedCreate.session.sessionId),
            false,
          );
          assert.equal(
            defaultRepoIds.includes(mcodeAbortedInv.session.sessionId),
            false,
          );
          assert.equal(
            defaultRepoIds.includes(secondAgyCreated.session.sessionId),
            false,
          );

          // Combined filtering (`--all-repos --harness mcode --status idle`) happens BEFORE pagination (`--limit 2` across 2 pages).
          const mcodeIdleP1Cli = await runSourceCliCommand({
            args: [
              "list",
              "--all-repos",
              "--harness",
              "mcode",
              "--status",
              "idle",
              "--limit",
              "2",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(mcodeIdleP1Cli.exitCode, 0, mcodeIdleP1Cli.stderr);
          const mcodeIdleP1 = parseStructuredData<{
            readonly items: readonly {
              readonly sessionId: string;
              readonly summaryStatus: string;
              readonly latestTurnStatus?: string;
            }[];
            readonly nextCursor?: string;
          }>(mcodeIdleP1Cli.stdout).data;
          assert.equal(mcodeIdleP1.items.length, 2);
          assert.ok(mcodeIdleP1.nextCursor !== undefined);

          const mcodeIdleP2Cli = await runSourceCliCommand({
            args: [
              "list",
              "--all-repos",
              "--harness",
              "mcode",
              "--status",
              "idle",
              "--limit",
              "2",
              "--cursor",
              mcodeIdleP1.nextCursor,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(mcodeIdleP2Cli.exitCode, 0, mcodeIdleP2Cli.stderr);
          const mcodeIdleP2 = parseStructuredData<{
            readonly items: readonly { readonly sessionId: string }[];
            readonly nextCursor?: string;
          }>(mcodeIdleP2Cli.stdout).data;
          assert.equal(mcodeIdleP2.items.length, 1);
          assert.equal(mcodeIdleP2.nextCursor, undefined);
          assert.deepStrictEqual(
            [
              ...mcodeIdleP1.items.map((s) => s.sessionId),
              ...mcodeIdleP2.items.map((s) => s.sessionId),
            ],
            [
              secondMcodeIdle.session.sessionId,
              mcodeIdle2.session.sessionId,
              mcodeIdle1.session.sessionId,
            ],
          );

          // Filter by harness + status + current repo (`--cwd secondRepo --harness agy --status created`).
          const secondAgyCli = await runSourceCliCommand({
            args: [
              "list",
              "--cwd",
              secondRepo,
              "--harness",
              "agy",
              "--status",
              "created",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(secondAgyCli.exitCode, 0, secondAgyCli.stderr);
          assert.deepStrictEqual(
            parseStructuredData<{
              readonly items: readonly { readonly sessionId: string }[];
            }>(secondAgyCli.stdout).data.items.map((s) => s.sessionId),
            [secondAgyCreated.session.sessionId],
          );

          // Suppress unused variables check while documenting full dataset.
          assert.ok(
            mcodeCreated.session.sessionId &&
              agyIdle.session.sessionId &&
              agyExtraIds.length === 45,
          );

          // Reject foreign/tampered cursor payloads (e.g. Hub sessions cursor or extra properties).
          const foreignCursor = Buffer.from(
            JSON.stringify({
              kind: "sessions",
              createdAtMs: 1,
              createdAt: "2026-12-16T00:00:00.000Z",
              sessionId: "ses_1",
            }),
            "utf8",
          ).toString("base64url");
          const extraKeyCursor = Buffer.from(
            JSON.stringify({
              c: "2026-12-16T00:00:00.000Z",
              s: "ses_1",
              extra: 1,
            }),
            "utf8",
          ).toString("base64url");
          for (const badCursor of [foreignCursor, extraKeyCursor]) {
            await assert.rejects(
              () => sdk.listSessions({ allRepos: true, cursor: badCursor }),
              (err: unknown) =>
                isStarClientError(err) &&
                err.category === "invalid_argument" &&
                err.code === "INVALID_CURSOR",
            );
          }

          // Clean up open sessions so test env exits cleanly.
          for (const sid of [
            mcodeCreated.session.sessionId,
            mcodeIdle1.session.sessionId,
            mcodeIdle2.session.sessionId,
            mcodeFailed.session.sessionId,
            agyIdle.session.sessionId,
            secondMcodeIdle.session.sessionId,
            secondAgyCreated.session.sessionId,
            ...agyExtraIds,
          ]) {
            await sdk.closeSession({ sessionId: sid });
          }
        },
      );
    },
  );

  void it(
    "distinguishes session summaryStatus from latestTurnStatus in both structured and text outputs and emits NextCursor in text mode",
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
                supportedEfforts: ["low"],
                defaultEffort: "low",
                enabled: true,
              },
            ],
            turns: [
              { matchPrompt: "turn-ok", resultText: "OK" },
              {
                matchPrompt: "turn-hang",
                hangUntilInterrupt: true,
                interruptDelayMs: 25,
              },
            ],
          },
        },
        async (envCtx) => {
          const sdk = createStarClientFromSubpath({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });

          const created = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          const idle = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "turn-ok",
          });
          const closedDone = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "turn-ok",
          });
          await sdk.closeSession({ sessionId: closedDone.session.sessionId });

          const abortedInv = await sdk.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "turn-hang",
          });
          const killCli = await runSourceCliCommand({
            args: ["kill", abortedInv.session.sessionId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(killCli.exitCode, 0, killCli.stderr);

          // Structured list exposes summaryStatus, latestTurnId, and latestTurnStatus directly.
          const structuredAll = await runSourceCliCommand({
            args: ["list", "--include-closed"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(structuredAll.exitCode, 0, structuredAll.stderr);
          const structuredItems = parseStructuredData<{
            readonly items: readonly {
              readonly sessionId: string;
              readonly summaryStatus: string;
              readonly latestTurnId?: string;
              readonly latestTurnStatus?: string;
            }[];
          }>(structuredAll.stdout).data.items;
          const byId = new Map(structuredItems.map((s) => [s.sessionId, s]));
          assert.equal(
            byId.get(created.session.sessionId)?.summaryStatus,
            "created",
          );
          assert.equal(
            byId.get(created.session.sessionId)?.latestTurnId,
            undefined,
          );
          assert.equal(
            byId.get(created.session.sessionId)?.latestTurnStatus,
            undefined,
          );
          assert.equal(byId.get(idle.session.sessionId)?.summaryStatus, "idle");
          assert.equal(
            byId.get(idle.session.sessionId)?.latestTurnId,
            idle.turn.turnId,
          );
          assert.equal(
            byId.get(idle.session.sessionId)?.latestTurnStatus,
            "completed",
          );
          assert.equal(
            byId.get(closedDone.session.sessionId)?.summaryStatus,
            "closed",
          );
          assert.equal(
            byId.get(closedDone.session.sessionId)?.latestTurnStatus,
            "completed",
          );
          assert.equal(
            byId.get(abortedInv.session.sessionId)?.summaryStatus,
            "aborted",
          );

          // Text output distinguishes summary vs latestTurn and prints `NextCursor: <cursor>` at the end.
          const page1Text = await runSourceCliCommand({
            args: [
              "list",
              "--include-closed",
              "--limit",
              "2",
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(page1Text.exitCode, 0, page1Text.stderr);
          const p1Lines = page1Text.stdout.trim().split(/\r?\n/u);
          const nextCursorLine = p1Lines.at(-1) ?? "";
          assert.match(nextCursorLine, /^NextCursor: \S+$/u);
          const cursorFromText = nextCursorLine.slice("NextCursor: ".length);

          assert.ok(
            page1Text.stdout.includes(
              `${abortedInv.session.sessionId}  summary=aborted latestTurn=${abortedInv.turn.status} turn=${abortedInv.turn.turnId}`,
            ) ||
              page1Text.stdout.includes(
                `${abortedInv.session.sessionId}  summary=aborted latestTurn=interrupted turn=${abortedInv.turn.turnId}`,
              ) ||
              page1Text.stdout.includes(
                `${abortedInv.session.sessionId}  summary=aborted latestTurn=`,
              ),
          );
          assert.ok(
            page1Text.stdout.includes(
              `${closedDone.session.sessionId}  summary=closed latestTurn=completed turn=${closedDone.turn.turnId}`,
            ),
            `Unexpected closed line in:\n${page1Text.stdout}`,
          );

          const page2Text = await runSourceCliCommand({
            args: [
              "list",
              "--include-closed",
              "--limit",
              "2",
              "--cursor",
              cursorFromText,
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(page2Text.exitCode, 0, page2Text.stderr);
          assert.equal(page2Text.stdout.includes("NextCursor:"), false);
          assert.ok(
            page2Text.stdout.includes(
              `${idle.session.sessionId}  summary=idle latestTurn=completed turn=${idle.turn.turnId}`,
            ),
            `Unexpected idle line in:\n${page2Text.stdout}`,
          );
          assert.ok(
            page2Text.stdout.includes(
              `${created.session.sessionId}  summary=created latestTurn=none`,
            ),
            `Unexpected created line in:\n${page2Text.stdout}`,
          );

          await sdk.closeSession({ sessionId: created.session.sessionId });
          await sdk.closeSession({ sessionId: idle.session.sessionId });
        },
      );
    },
  );

  void it(
    "paginates session turns via SDK and star turns CLI (>50 turns), preserves turn 30 lookup via star status, isolates sessions, and handles empty/unknown/interrupted/failed/closed/invalid-cursor cases",
    { timeout: 120_000 },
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
                defaultEffort: "low",
                enabled: true,
              },
            ],
            turns: [
              {
                matchPromptIncludes: "turn-history-30-",
                resultText: "REPLY_FOR_TURN_30_EXACT",
                observedTarget: {
                  model: "acme/diverged-model",
                  effort: "high",
                  provider: "acme",
                },
              },
              {
                matchPromptIncludes: "turn-history-fail",
                updates: [
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg_partial_fail",
                    content: {
                      type: "text",
                      text: "PARTIAL_NATIVE_OUTPUT_BEFORE_FAIL",
                    },
                  },
                ],
                failTurn: {
                  rpcCode: -32603,
                  message: "synthetic adapter failure",
                },
              },
              {
                matchPromptIncludes: "turn-history-hang-partial",
                updates: [
                  {
                    sessionUpdate: "agent_message_chunk",
                    messageId: "msg_partial_interrupt",
                    content: {
                      type: "text",
                      text: "PARTIAL_BEFORE_INTERRUPT",
                    },
                  },
                ],
                hangUntilInterrupt: true,
                interruptDelayMs: 20,
              },
              {
                matchPromptIncludes: "turn-history-hang",
                hangUntilInterrupt: true,
                interruptDelayMs: 20,
              },
              {
                matchPromptIncludes: "turn-history-",
                resultText: "REPLY_FOR_GENERIC_TURN",
              },
            ],
          },
        },
        async (envCtx) => {
          const sdk = createStarClientFromSubpath({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });

          // CLI schema & help contracts for `turns`: v7 schema, structured/text only, no internal terms.
          const turnsHelp = await runSourceCliCommand({
            args: ["turns", "--help"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(turnsHelp.exitCode, 0, turnsHelp.stderr);
          assert.match(turnsHelp.stdout, /--limit <n>/u);
          assert.match(turnsHelp.stdout, /--cursor <nextCursor>/u);
          assert.doesNotMatch(turnsHelp.stdout, /(sqlite|hono|ipc|outbox)/iu);

          const turnsSchemaRun = await runSourceCliCommand({
            args: ["turns", "--schema"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(turnsSchemaRun.exitCode, 0, turnsSchemaRun.stderr);
          const turnsSchemaDoc = JSON.parse(turnsSchemaRun.stdout) as {
            readonly schemaVersion: string;
            readonly outputs: {
              readonly default: string;
              readonly modes: Record<string, unknown>;
            };
          };
          assert.equal(turnsSchemaDoc.schemaVersion, "7");
          assert.equal(turnsSchemaDoc.outputs.default, "structured");
          assert.deepStrictEqual(
            Object.keys(turnsSchemaDoc.outputs.modes).toSorted(),
            ["structured", "text"],
          );

          // Usage failures (exit 2) even under `--output text`.
          for (const badArgs of [
            ["turns", "ses_dummy", "--limit", "0"],
            ["turns", "ses_dummy", "--limit", "-1"],
            ["turns", "ses_dummy", "--limit", "abc"],
            ["turns", "ses_dummy", "--limit", "0", "--output", "text"],
            ["turns", "ses_dummy", "--cursor", ""],
          ]) {
            const badUsage = await runSourceCliCommand({
              args: badArgs,
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(
              badUsage.exitCode,
              2,
              `Expected exit 2 for ${JSON.stringify(badArgs)}, got ${String(badUsage.exitCode)}: ${badUsage.stderr}`,
            );
            assert.equal(badUsage.stdout, "");
          }

          // Unknown session -> 404 SESSION_NOT_FOUND (CLI exit 1 notFound, even with bad cursor).
          const missingCli = await runSourceCliCommand({
            args: [
              "turns",
              "ses_missing_turns",
              "--cursor",
              "not-valid-cursor",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(missingCli.exitCode, 1, missingCli.stderr);
          assert.equal(missingCli.stdout, "");
          const missingParsed = parseStructuredFailure(missingCli.stderr);
          assert.equal(missingParsed.variant, "notFound");
          assert.equal(missingParsed.data.id, "ses_missing_turns");
          assert.match(missingParsed.data.message, /not found/iu);

          await assert.rejects(
            () =>
              sdk.listTurns({
                sessionId: "ses_missing_turns",
                cursor: "not-valid-cursor",
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "not_found" &&
              err.code === "SESSION_NOT_FOUND",
          );

          // Known empty session -> empty items without nextCursor.
          const emptySession = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          const emptyStatusText = await runSourceCliCommand({
            args: [
              "status",
              emptySession.session.sessionId,
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(emptyStatusText.exitCode, 0, emptyStatusText.stderr);
          assert.match(emptyStatusText.stdout, /turns=0/u);
          assert.match(emptyStatusText.stdout, /Latest Turn: none/u);

          const emptyTurnsSdk = await sdk.listTurns({
            sessionId: emptySession.session.sessionId,
          });
          assert.deepStrictEqual(emptyTurnsSdk, {
            sessionId: emptySession.session.sessionId,
            items: [],
            archiveSync: {
              scope: "session",
              archiveMode: "local_only",
              state: "local_only",
              pendingCount: 0,
              pendingBytes: 0,
            },
          });
          const emptyTurnsCli = await runSourceCliCommand({
            args: ["turns", emptySession.session.sessionId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(emptyTurnsCli.exitCode, 0, emptyTurnsCli.stderr);
          assert.deepStrictEqual(
            parseStructuredData(emptyTurnsCli.stdout).data,
            emptyTurnsSdk,
          );
          const emptyTurnsText = await runSourceCliCommand({
            args: ["turns", emptySession.session.sessionId, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(emptyTurnsText.exitCode, 0, emptyTurnsText.stderr);
          assert.equal(emptyTurnsText.stdout.includes("NextCursor:"), false);

          // Create session A with 55 turns (including interrupted & failed turns) and session B with 2 turns.
          const sessionA = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          const sidA = sessionA.session.sessionId;
          let turn30Id = "";
          let interruptedTurnId = "";
          let interruptedPartialTurnId = "";
          let failedTurnId = "";
          const largeMarker = "LARGE_PROMPT_BODY_MARKER_08_".repeat(6);

          for (let seq = 1; seq <= 55; seq += 1) {
            if (seq === 12 || seq === 14) {
              const promptPrefix =
                seq === 14 ? "turn-history-hang-partial" : "turn-history-hang";
              const hung = await sdk.sendTurn({
                sessionId: sidA,
                prompt: `${promptPrefix}-${largeMarker}`,
              });
              await sdk.interrupt({
                sessionId: sidA,
                turnId: hung.turn.turnId,
              });
              const settled = await sdk.waitForTurns({
                ids: [hung.turn.turnId],
                timeoutMs: 10_000,
              });
              assert.equal(settled.turns[0]?.status, "interrupted");
              if (seq === 12) {
                interruptedTurnId = hung.turn.turnId;
              } else {
                interruptedPartialTurnId = hung.turn.turnId;
              }
              continue;
            }
            if (seq === 13) {
              const failed = await sdk.sendTurnAndWait({
                sessionId: sidA,
                prompt: `turn-history-fail-${largeMarker}`,
              });
              assert.equal(failed.wait.turns[0]?.status, "failed");
              failedTurnId = failed.turn.turnId;
              continue;
            }
            const prompt =
              seq === 30
                ? `turn-history-30-specific-prompt-${largeMarker}`
                : `turn-history-${String(seq)}-${largeMarker}`;
            const sent = await sdk.sendTurnAndWait({
              sessionId: sidA,
              prompt,
            });
            assert.equal(sent.wait.turns[0]?.status, "completed");
            if (seq === 30) {
              turn30Id = sent.turn.turnId;
            }
          }

          const sessionB = await sdk.invokeAndWait({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "turn-history-other-session-1",
          });
          await sdk.sendTurnAndWait({
            sessionId: sessionB.session.sessionId,
            prompt: "turn-history-other-session-2",
          });

          // Verify `star status <sessionId>` reports turnCount=55 & latestTurnId/Status in both structured & text.
          const statusAStruct = await runSourceCliCommand({
            args: ["status", sidA],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(statusAStruct.exitCode, 0, statusAStruct.stderr);
          const statusAData = parseStructuredData<{
            readonly session: {
              readonly turnCount: number;
              readonly latestTurnId?: string;
              readonly latestTurnStatus?: string;
            };
          }>(statusAStruct.stdout).data;
          assert.equal(statusAData.session.turnCount, 55);
          assert.ok(statusAData.session.latestTurnId !== undefined);
          assert.equal(statusAData.session.latestTurnStatus, "completed");

          const statusAText = await runSourceCliCommand({
            args: ["status", sidA, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(statusAText.exitCode, 0, statusAText.stderr);
          assert.match(statusAText.stdout, /turns=55/u);
          assert.ok(
            statusAText.stdout.includes(
              `Latest Turn ${statusAData.session.latestTurnId}: completed`,
            ),
          );

          // Default page (50): returns turnSeq 1..50, no body leaks, finds turn 30.
          const p1Cli = await runSourceCliCommand({
            args: ["turns", sidA],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(p1Cli.exitCode, 0, p1Cli.stderr);
          assert.equal(p1Cli.stdout.includes(largeMarker), false);
          assert.equal(p1Cli.stdout.includes("REPLY_FOR_TURN_30_EXACT"), false);
          const p1Envelope = parseStructuredData<unknown>(p1Cli.stdout);
          const p1 = turnsPageResponseSchema.parse(p1Envelope.data);
          assert.equal(p1.sessionId, sidA);
          assert.equal(p1.items.length, 50);
          assert.ok(p1.nextCursor !== undefined);
          assert.deepStrictEqual(
            p1.items.map((item) => item.turnSeq),
            Array.from({ length: 50 }, (_, i) => i + 1),
          );
          assert.equal(
            p1.items.some((item) => item.sessionId !== sidA),
            false,
          );

          const p1Sdk = await sdk.listTurns({ sessionId: sidA });
          assert.deepStrictEqual(p1Sdk, p1);

          // Check interrupted & failed turns in page 1 do not fabricate answers.
          const t12Summary = p1.items.find(
            (item) => item.turnId === interruptedTurnId,
          )!;
          assert.equal(t12Summary.status, "interrupted");
          assert.equal(t12Summary.hasPromptText, true);
          assert.equal(t12Summary.hasResultText, false);
          assert.equal(t12Summary.error?.code, "interrupted");

          const t13Summary = p1.items.find(
            (item) => item.turnId === failedTurnId,
          )!;
          assert.equal(t13Summary.status, "failed");
          assert.equal(t13Summary.hasPromptText, true);
          assert.equal(t13Summary.hasResultText, false);
          assert.equal(t13Summary.hasTranscriptGap, true);
          assert.equal(t13Summary.error?.code, "harness_error");

          const t14Summary = p1.items.find(
            (item) => item.turnId === interruptedPartialTurnId,
          )!;
          assert.equal(t14Summary.status, "interrupted");
          assert.equal(t14Summary.hasPromptText, true);
          assert.equal(t14Summary.hasResultText, true);
          assert.equal(t14Summary.error?.code, "interrupted");

          // Turn 30 found on page 1 -> `star status <turn30Id>` retrieves turn 30's exact prompt & reply even after turns 31..55 exist.
          const foundTurn30 = p1.items.find((item) => item.turnSeq === 30)!;
          assert.equal(foundTurn30.turnId, turn30Id);
          assert.ok(foundTurn30.targetDivergence !== undefined);

          const turn30StatusCli = await runSourceCliCommand({
            args: ["status", turn30Id],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(turn30StatusCli.exitCode, 0, turn30StatusCli.stderr);
          const turn30Data = parseStructuredData<{
            readonly turn: {
              readonly turnId: string;
              readonly turnSeq: number;
              readonly status: string;
              readonly promptText?: string;
              readonly resultText?: string;
            };
          }>(turn30StatusCli.stdout).data;
          assert.equal(turn30Data.turn.turnId, turn30Id);
          assert.equal(turn30Data.turn.turnSeq, 30);
          assert.equal(turn30Data.turn.status, "completed");
          assert.equal(
            turn30Data.turn.promptText,
            `turn-history-30-specific-prompt-${largeMarker}`,
          );
          assert.equal(turn30Data.turn.resultText, "REPLY_FOR_TURN_30_EXACT");

          const turn30StatusText = await runSourceCliCommand({
            args: ["status", turn30Id, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(turn30StatusText.exitCode, 0, turn30StatusText.stderr);
          assert.ok(
            turn30StatusText.stdout.includes(
              `Prompt: turn-history-30-specific-prompt-${largeMarker}`,
            ),
          );
          assert.ok(
            turn30StatusText.stdout.includes("Result: REPLY_FOR_TURN_30_EXACT"),
          );

          // Native interrupted & failed turn status keeps native available fields without fabricating resultText.
          const interruptedStatus = await sdk.getTurnStatus({
            turnId: interruptedTurnId,
          });
          assert.equal(interruptedStatus.turn.status, "interrupted");
          assert.equal(interruptedStatus.turn.resultText, undefined);
          assert.equal(interruptedStatus.turn.error?.code, "interrupted");

          const failedStatus = await sdk.getTurnStatus({
            turnId: failedTurnId,
          });
          assert.equal(failedStatus.turn.status, "failed");
          assert.equal(failedStatus.turn.resultText, undefined);
          assert.equal(failedStatus.turn.error?.code, "harness_error");

          const interruptedPartialStatus = await sdk.getTurnStatus({
            turnId: interruptedPartialTurnId,
          });
          assert.equal(interruptedPartialStatus.turn.status, "interrupted");
          assert.equal(
            interruptedPartialStatus.turn.resultText,
            "PARTIAL_BEFORE_INTERRUPT",
          );
          assert.equal(
            interruptedPartialStatus.turn.error?.code,
            "interrupted",
          );

          // Page 2 with cursor: returns 51..55 without nextCursor, zero gaps/duplicates.
          const p2Cli = await runSourceCliCommand({
            args: ["turns", sidA, "--cursor", p1.nextCursor],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(p2Cli.exitCode, 0, p2Cli.stderr);
          const p2 = turnsPageResponseSchema.parse(
            parseStructuredData(p2Cli.stdout).data,
          );
          assert.deepStrictEqual(
            p2.items.map((item) => item.turnSeq),
            [51, 52, 53, 54, 55],
          );
          assert.equal(p2.nextCursor, undefined);

          // Text output with custom limit prints NextCursor on page 1 and omits it on last page.
          const textP1 = await runSourceCliCommand({
            args: ["turns", sidA, "--limit", "15", "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(textP1.exitCode, 0, textP1.stderr);
          assert.match(textP1.stdout, /^#1\s+trn_/mu);
          assert.match(textP1.stdout, /error=interrupted:/u);
          assert.match(textP1.stdout, /error=harness_error:/u);
          const textCursorLine =
            textP1.stdout.trim().split(/\r?\n/u).at(-1) ?? "";
          assert.match(textCursorLine, /^NextCursor: \S+$/u);

          const textDefault = await runSourceCliCommand({
            args: ["turns", sidA, "--output", "text"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(textDefault.exitCode, 0, textDefault.stderr);
          assert.match(textDefault.stdout, /#30\s+trn_.*divergence=/u);
          const defaultCursorLine =
            textDefault.stdout.trim().split(/\r?\n/u).at(-1) ?? "";
          assert.match(defaultCursorLine, /^NextCursor: \S+$/u);

          const textLast = await runSourceCliCommand({
            args: [
              "turns",
              sidA,
              "--cursor",
              p1.nextCursor,
              "--output",
              "text",
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(textLast.exitCode, 0, textLast.stderr);
          assert.equal(textLast.stdout.includes("NextCursor:"), false);

          // Cross-session cursor & invalid cursors & limit > 1000 fail cleanly.
          const crossCursorCli = await runSourceCliCommand({
            args: [
              "turns",
              sessionB.session.sessionId,
              "--cursor",
              p1.nextCursor,
            ],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(crossCursorCli.exitCode, 1);
          assert.equal(
            parseStructuredFailure(crossCursorCli.stderr).data.code,
            "INVALID_CURSOR",
          );

          const badCursorCli = await runSourceCliCommand({
            args: ["turns", sidA, "--cursor", "not-a-valid-cursor"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(badCursorCli.exitCode, 1);
          assert.equal(
            parseStructuredFailure(badCursorCli.stderr).data.code,
            "INVALID_CURSOR",
          );

          const overLimitCli = await runSourceCliCommand({
            args: ["turns", sidA, "--limit", "1001"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(overLimitCli.exitCode, 1);
          assert.equal(
            parseStructuredFailure(overLimitCli.stderr).data.code,
            "INVALID_ARGUMENT",
          );

          for (const badSdkInput of [
            { sessionId: sidA, limit: 0 },
            { sessionId: sidA, limit: 1001 },
            { sessionId: sidA, cursor: "   " },
          ]) {
            await assert.rejects(
              () => sdk.listTurns(badSdkInput),
              (err: unknown) =>
                isStarClientError(err) &&
                err.category === "invalid_argument" &&
                err.code === "INVALID_ARGUMENT",
            );
          }

          // Closed session remains queryable via `star turns` and `star status <turn30Id>`.
          await sdk.closeSession({ sessionId: sidA });
          const closedTurns = await sdk.listTurns({
            sessionId: sidA,
            limit: 20,
            cursor: p1.nextCursor,
          });
          assert.deepStrictEqual(
            closedTurns.items.map((item) => item.turnSeq),
            [51, 52, 53, 54, 55],
          );
          const closedTurn30 = await sdk.getTurnStatus({ turnId: turn30Id });
          assert.equal(closedTurn30.turn.resultText, "REPLY_FOR_TURN_30_EXACT");

          // STAR_MANAGED guard.
          const managedTurns = await runSourceCliCommand({
            args: ["turns", sidA],
            cwd: envCtx.repoDir,
            env: { ...envCtx.env, STAR_MANAGED: "1" },
          });
          assert.equal(managedTurns.exitCode, 1);
          assert.equal(
            parseStructuredFailure(managedTurns.stderr).data.code,
            "MANAGED_RECURSION_FORBIDDEN",
          );

          await sdk.closeSession({ sessionId: emptySession.session.sessionId });
          await sdk.closeSession({ sessionId: sessionB.session.sessionId });
        },
      );
    },
  );

  void it(
    "reconciles unknown turns before SQL filtering and pagination in star list (finding newly lost sessions and preventing shifted-page misses)",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const started1 = path.join(envCtx.rootDir, "unk-started-1.flag");
        const started2 = path.join(envCtx.rootDir, "unk-started-2.flag");
        const started3 = path.join(envCtx.rootDir, "unk-started-3.flag");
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
              matchPrompt: "unk-1",
              turnStartedFile: started1,
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
              keepAliveOnStdinEof: true,
            },
            {
              matchPrompt: "unk-2",
              turnStartedFile: started2,
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
              keepAliveOnStdinEof: true,
            },
            {
              matchPrompt: "unk-3",
              turnStartedFile: started3,
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
              keepAliveOnStdinEof: true,
            },
          ],
        });

        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });

        const waitUntilExists = async (filePath: string) => {
          const deadline = Date.now() + 10_000;
          while (!existsSync(filePath) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
          assert.equal(existsSync(filePath), true, `Expected ${filePath}`);
        };

        const waitPidDead = async (pid: number) => {
          const deadline = Date.now() + 10_000;
          while (Date.now() < deadline) {
            try {
              process.kill(pid, 0);
            } catch {
              return;
            }
            await new Promise((r) => setTimeout(r, 25));
          }
          throw new Error(`Timed out waiting for pid ${String(pid)} to exit`);
        };

        const launchDetachedWorktreeUnknown = async (
          prompt: string,
          startedFile: string,
        ): Promise<{ readonly sessionId: string; readonly pid: number }> => {
          const inv = await sdk.invoke({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "worktree",
            prompt,
          });
          await waitUntilExists(startedFile);
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const diag = await envCtx.readDiagnostics();
            const proc = diag?.workerPool.managedProcesses[0];
            if (proc !== undefined) {
              return { sessionId: inv.session.sessionId, pid: proc.pid };
            }
            await new Promise((r) => setTimeout(r, 25));
          }
          throw new Error(`Missing worker pid for ${prompt}`);
        };

        // Launch 3 worktree turns across daemon crashes so each turn owns an independent live worker PID.
        const s1 = await launchDetachedWorktreeUnknown("unk-1", started1);
        await envCtx.killDaemonForcefully();
        const s2 = await launchDetachedWorktreeUnknown("unk-2", started2);
        await envCtx.killDaemonForcefully();
        const s3 = await launchDetachedWorktreeUnknown("unk-3", started3);
        await envCtx.killDaemonForcefully();

        // Start a fresh daemon via `star list --status unknown`: all 3 live workers become `unknown` in SQLite.
        const initialUnknownCli = await runSourceCliCommand({
          args: ["list", "--status", "unknown"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(initialUnknownCli.exitCode, 0, initialUnknownCli.stderr);
        const initialUnknownIds = parseStructuredData<{
          readonly items: readonly { readonly sessionId: string }[];
        }>(initialUnknownCli.stdout).data.items.map((item) => item.sessionId);
        assert.deepStrictEqual(
          initialUnknownIds.toSorted(),
          [s1.sessionId, s2.sessionId, s3.sessionId].toSorted(),
        );

        // Now kill the two newest workers (s3 and s2) while keeping the oldest worker (s1) alive.
        // Without pre-query reconciliation, `--status unknown --limit 1` would only re-verify s3
        // and return s2 (whose worker is dead!) on the refreshed page, and `--status lost` would miss both.
        for (const pid of [s3.pid, s2.pid]) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            process.kill(pid, "SIGKILL");
          }
          await waitPidDead(pid);
        }

        const unknownPage1Cli = await runSourceCliCommand({
          args: ["list", "--status", "unknown", "--limit", "1"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(unknownPage1Cli.exitCode, 0, unknownPage1Cli.stderr);
        const unknownPage1 = parseStructuredData<{
          readonly items: readonly {
            readonly sessionId: string;
            readonly summaryStatus: string;
            readonly latestTurnStatus?: string;
          }[];
          readonly nextCursor?: string;
        }>(unknownPage1Cli.stdout).data;
        assert.deepStrictEqual(
          unknownPage1.items.map((item) => item.sessionId),
          [s1.sessionId],
        );
        assert.equal(unknownPage1.nextCursor, undefined);

        const lostCli = await runSourceCliCommand({
          args: ["list", "--status", "lost"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(lostCli.exitCode, 0, lostCli.stderr);
        const lostIds = parseStructuredData<{
          readonly items: readonly {
            readonly sessionId: string;
            readonly summaryStatus: string;
            readonly latestTurnStatus?: string;
          }[];
        }>(lostCli.stdout).data.items.map((item) => item.sessionId);
        assert.deepStrictEqual(
          lostIds.toSorted(),
          [s2.sessionId, s3.sessionId].toSorted(),
        );

        // Kill the last surviving worker (s1) and immediately query `--status lost` directly (without querying `unknown` first).
        try {
          process.kill(-s1.pid, "SIGKILL");
        } catch {
          process.kill(s1.pid, "SIGKILL");
        }
        await waitPidDead(s1.pid);

        const lostAllCli = await runSourceCliCommand({
          args: ["list", "--status", "lost"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(lostAllCli.exitCode, 0, lostAllCli.stderr);
        const lostAllIds = parseStructuredData<{
          readonly items: readonly { readonly sessionId: string }[];
        }>(lostAllCli.stdout).data.items.map((item) => item.sessionId);
        assert.deepStrictEqual(
          lostAllIds.toSorted(),
          [s1.sessionId, s2.sessionId, s3.sessionId].toSorted(),
        );

        for (const sid of [s1.sessionId, s2.sessionId, s3.sessionId]) {
          await sdk.closeSession({ sessionId: sid });
        }
      });
    },
  );

  void it("rejects whitespace-only cursors consistently with INVALID_ARGUMENT across all five paginated SDK methods", async () => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.STAR_MANAGED;
    const sdk = createStarClientFromSubpath({
      env: cleanEnv,
      cwd: process.cwd(),
    });
    const checks: readonly (() => Promise<unknown>)[] = [
      () => sdk.listSessions({ allRepos: true, cursor: "   " }),
      () => sdk.listTurns({ sessionId: "ses_1", cursor: "   " }),
      () => sdk.listToolCalls({ id: "ses_1", cursor: "   " }),
      () => sdk.listTranscript({ id: "ses_1", cursor: "   " }),
      () => sdk.listLedger({ id: "ses_1", cursor: "   " }),
    ];
    for (const invoke of checks) {
      await assert.rejects(
        invoke,
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "invalid_argument" &&
          err.code === "INVALID_ARGUMENT",
      );
    }
  });
});
