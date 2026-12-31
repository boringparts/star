import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createStarClient, isStarClientError } from "../../src/client/index.ts";
import { ensureDaemonClient } from "../../src/rpc/ensure-daemon.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5000,
  stepMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(
    `Timed out after ${String(timeoutMs)}ms waiting for condition`,
  );
}

function writeMockOpenCodeSharedBinary(options: {
  readonly binDir: string;
  readonly gateBFile: string;
  readonly interruptLogPath: string;
  readonly promptLogPath?: string;
}): string {
  const binPath = path.join(options.binDir, "opencode");
  const script = `#!${process.execPath} --disable-warning=ExperimentalWarning
import http from "node:http";
import fs from "node:fs";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("opencode v2.4.5\\n");
  process.exit(0);
}
if (args[0] !== "serve") {
  process.stderr.write("Unexpected args: " + JSON.stringify(args) + "\\n");
  process.exit(2);
}

const password = process.env.OPENCODE_PASSWORD || "";
const expectedAuth = "Basic " + Buffer.from("opencode:" + password, "utf8").toString("base64");
const gateBFile = ${JSON.stringify(options.gateBFile)};
const interruptLogPath = ${JSON.stringify(options.interruptLogPath)};
const promptLogPath = ${JSON.stringify(options.promptLogPath ?? null)};
const sseClients = new Set();
let seq = 0;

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

const prompts = new Map();
let background;
const server = http.createServer(async (req, res) => {
  if (req.headers.authorization !== expectedAuth) {
    res.statusCode = 401;
    res.end("Unauthorized");
    return;
  }
  const u = new URL(req.url, "http://127.0.0.1");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/api/info") {
    return res.end(JSON.stringify({ version: "2.4.5", pid: process.pid }));
  }
  if (u.pathname === "/api/event") {
    res.setHeader("content-type", "text/event-stream");
    res.flushHeaders();
    sseClients.add(res);
    res.write("data: " + JSON.stringify({ id: "evt_0", type: "server.connected", data: { stream: "s" } }) + "\\n\\n");
    req.on("close", () => sseClients.delete(res));
    return;
  }
  if (u.pathname === "/api/plugin") {
    return res.end(JSON.stringify({ data: [{ id: "builtin", state: { status: "active" } }] }));
  }
  if (u.pathname === "/api/provider") {
    return res.end(JSON.stringify({ data: [{ id: "acme", activation: "auto" }] }));
  }
  if (u.pathname === "/api/model/default") {
    return res.end(JSON.stringify({ data: { providerID: "acme", id: "shared-model" } }));
  }
  if (u.pathname === "/api/model") {
    return res.end(JSON.stringify({
      data: [
        {
          id: "shared-model",
          modelID: "shared-model",
          providerID: "acme",
          name: "Shared Model",
          type: "chat",
          enabled: true,
          status: "active",
          variants: [{ id: "low" }],
          cost: [],
        },
      ],
    }));
  }
  if (req.method === "POST" && u.pathname === "/api/session") {
    const body = await readJson(req);
    seq += 1;
    const sid = "ses_mock_oc_" + String(seq);
    return res.end(JSON.stringify({ data: { id: sid, model: body.model, location: body.location } }));
  }
  const previous = prompts.get(u.pathname.split("/")[3]);
  if (req.method === "GET" && (previous === "oc-background-reconnect" || previous === "oc-queued-before-delivery")) {
    const id = u.pathname.split("/")[3];
    if (u.pathname === "/api/session/" + id) return res.end(JSON.stringify({ data: { id, outcome: "succeeded", ...(previous === "oc-queued-before-delivery" ? {time: {busy: 2, idle: 1}} : {}) } }));
    if (u.pathname === "/api/session/" + id + "/message") {
      const reply = (text) => ({ id: "msg_" + text, type: "assistant", finish: "stop", content: [{ type: "text", text }] });
      return res.end(JSON.stringify({ data: [
        { id: "idle_2", type: "idle", outcome: "succeeded" }, reply("ready"),
        { id: "msg_wake", type: "synthetic", metadata: { source: "shell", shellID: "sh_sleep" } },
        { id: "idle_1", type: "idle", outcome: "succeeded" }, reply("waiting"),
        { id: "msg_user", type: "user" },
      ] }));
    }
  }
  if (req.method === "GET" && u.pathname === "/api/experimental/job") {
    return res.end(JSON.stringify({ data: background ? [...background.jobs.values()] : [] }));
  }
  if (req.method === "POST" && /^\\/api\\/experimental\\/job\\/[^/]+\\/cancel$/.test(u.pathname) && background) {
    const id = u.pathname.split("/")[4];
    if (background.jobs.delete(id)) {
      fs.appendFileSync(interruptLogPath + ".cancel", id + "\\n");
      background.cancel(id);
      if (!background.jobs.size) background = undefined;
    }
    return res.end("{}");
  }
  if (req.method === "GET" && /^\\/api\\/session\\/([^/]+)\\/inbox$/.test(u.pathname)) {
    return res.end(JSON.stringify({ data: [] }));
  }
  if (req.method === "POST" && /^\\/api\\/session\\/([^/]+)\\/interrupt$/.test(u.pathname)) {
    const sid = u.pathname.split("/")[3];
    const log = fs.existsSync(interruptLogPath) ? JSON.parse(fs.readFileSync(interruptLogPath, "utf8")) : [];
    log.push({ sid, promptText: prompts.get(sid) ?? "" });
    fs.writeFileSync(interruptLogPath, JSON.stringify(log));
    if (prompts.get(sid) === "oc-background-quiet" || prompts.get(sid) === "oc-background-cancel-all") return res.end(JSON.stringify({ interrupted: false }));
    if (prompts.get(sid) === "oc-background-shell" && !background) {
      emitSse({ id: "cancel_" + sid, type: "session.execution.interrupted", data: { sessionID: sid } });
      return res.end(JSON.stringify({ interrupted: true }));
    }
    // Intentionally ignore interrupt for prompt "oc-a-ignore-interrupt" so force close must arbitrate.
    return res.end(JSON.stringify({ data: { interrupted: false } }));
  }
  if (req.method === "POST" && /^\\/api\\/session\\/([^/]+)\\/prompt$/.test(u.pathname)) {
    const sid = u.pathname.split("/")[3];
    const body = await readJson(req);
    prompts.set(sid, body.text);
    if (promptLogPath) fs.appendFileSync(promptLogPath, body.text + "\\n");
    const inb = "inb_" + sid;
    res.end(JSON.stringify({ data: { id: inb, sessionID: sid } }));
    if (body.text === "oc-queued-before-delivery") {
      for (const stream of sseClients) stream.end();
      while (!fs.existsSync(gateBFile)) await new Promise(resolve => setTimeout(resolve, 20));
      const emit = (type, data = {}) => emitSse({ id: type + "_queued", type: "session." + type, data: { sessionID: sid, ...data } });
      emit("execution.started");
      emit("inbox.delivered", { inboxID: inb });
      emit("text.ended", {assistantMessageID: "msg_new", ordinal: 0, text: "new reply"});
      emit("execution.succeeded");
      return;
    }
    emitSse({ id: "e1_" + sid, type: "session.execution.started", data: { sessionID: sid } });
    emitSse({ id: "e2_" + sid, type: "session.inbox.delivered", data: { sessionID: sid, inboxID: inb } });
    if (body.text.startsWith("oc-background-")) {
      let index = 0;
      const emit = (type, data = {}) => emitSse({ id: "bg_" + sid + "_" + (++index), type, data });
      const session = (type, data = {}) => emit("session." + type, { sessionID: sid, ...data });
      const job = (id, status) => ({ kind: "shell", sessionID: sid, id, shellID: id, status });
      const jobs = new Map();
      const shell = (id, command, status) => {
        const call = { assistantMessageID: "msg_" + id, id: "call_" + id };
        session("tool.input.started", { ...call, name: "shell" });
        session("tool.called", { ...call, input: { command } });
        if (status === "running") {
          jobs.set(id, job(id, status));
          emit("experimental.job.updated", { info: jobs.get(id) });
        }
        const metadata = status === "running" ? { shellID: id, status } : { status, exit: 0 };
        session("tool.success", { ...call, metadata, content: [] });
        if (status === "completed") emit("experimental.job.updated", { info: job(id, status) });
      };
      const reply = (text) => {
        session("text.ended", { assistantMessageID: "msg_reply_" + index, ordinal: 0, text });
        session("execution.succeeded");
      };
      const wake = (id, state, alreadyRunning = false) => {
        const inboxID = "inb_" + id;
        const metadata = { source: "shell", jobID: id, shellID: id, state };
        session("inbox.enqueued", { inboxID, item: { type: "synthetic", delivery: "steer", payload: { metadata, text: state } } });
        emit("experimental.job.updated", { info: job(id, state) });
        if (!alreadyRunning) session("execution.started");
        session("inbox.delivered", { inboxID });
      };
      shell("sh_sleep", "sleep 16", "running");
      if (body.text === "oc-background-reconnect") {
        for (const stream of sseClients) stream.end();
        return;
      }
      if (body.text === "oc-background-early") {
        wake("sh_sleep", "completed", true);
      } else {
        const multi = body.text === "oc-background-multi";
        const cancelAll = body.text === "oc-background-cancel-all";
        if (multi || cancelAll) shell("sh_fast", "sleep 8", "running");
        background = {
          jobs,
          cancel: (id) => {
            if (body.text === "oc-background-quiet" || (cancelAll && !jobs.size)) {
              emit("experimental.job.updated", { info: job(id, "cancelled") });
              return;
            }
            wake(id, "cancelled");
            if (cancelAll) {
              session("text.ended", { assistantMessageID: "msg_cancel", ordinal: 0, text: "Stopping the jobs" });
              session("execution.interrupted");
            }
          }
        };
        reply("waiting");
        if (multi) {
          jobs.delete("sh_fast");
          wake("sh_fast", "completed");
          shell("sh_write_fast", "date > fast.txt", "completed");
          reply("fast");
        }
        while (background && !fs.existsSync(gateBFile)) await new Promise(resolve => setTimeout(resolve, 20));
        if (!background) return;
        background = undefined;
        emit("shell.exited", { id: "sh_sleep", status: "exited", exit: 0 });
        wake("sh_sleep", "completed");
      }
      shell("sh_write", "date > completed.txt", "completed");
      reply("ready");
      return;
    }
    if (body.text === "oc-b-gated-survive") {
      const poll = setInterval(() => {
        if (fs.existsSync(gateBFile)) {
          clearInterval(poll);
          emitSse({ id: "e3_" + sid, type: "session.text.ended", data: { sessionID: sid, assistantMessageID: "m_" + sid, ordinal: 0, text: "OC-B-survived" } });
          emitSse({ id: "e4_" + sid, type: "session.execution.succeeded", data: { sessionID: sid } });
        }
      }, 20);
      poll.unref();
    }
    return;
  }
  res.statusCode = 404;
  res.end();
});
server.listen(0, "127.0.0.1", () => {
  process.stdout.write(JSON.stringify({ url: "http://127.0.0.1:" + server.address().port }) + "\\n");
});
process.stdin.resume();
process.stdin.on("end", () => { server.closeAllConnections(); server.close(() => process.exit(0)); });
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

function parseJsonStdout<T>(stdout: string): {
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

function parseJsonStderr<
  T = {
    readonly code: string;
    readonly message: string;
    readonly id?: string;
  },
>(
  stderr: string,
): {
  readonly schemaVersion: string;
  readonly command: string;
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
} {
  return JSON.parse(stderr) as {
    readonly schemaVersion: string;
    readonly command: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: T;
  };
}

void describe("Isolated interruption, close, kill, and gc via SDK and CLI", () => {
  void it(
    "enforces STAR_MANAGED guard and validates inputs before touching daemon on SDK and CLI",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const freshRoot = mkdtempSync(path.join(tmpdir(), "star-managed-"));
        try {
          const untouchedStateDir = path.join(freshRoot, "state");
          const untouchedSocket = path.join(freshRoot, "daemon.sock");
          const managedEnv = {
            ...envCtx.env,
            STAR_MANAGED: "1",
            STAR_STATE_DIR: untouchedStateDir,
            STAR_SOCKET_PATH: untouchedSocket,
          };

          assert.throws(
            () =>
              createStarClient({
                env: managedEnv,
                cwd: envCtx.repoDir,
              }),
            (error: unknown) =>
              isStarClientError(error) &&
              error.category === "managed_forbidden" &&
              error.code === "MANAGED_RECURSION_FORBIDDEN",
          );

          // Simulate STAR_MANAGED toggled after client creation via process.env.
          const dynamicClient = createStarClient({
            stateDir: untouchedStateDir,
            socketPath: untouchedSocket,
            cwd: envCtx.repoDir,
          });
          const previousManaged = process.env.STAR_MANAGED;
          process.env.STAR_MANAGED = "1";
          try {
            const clientOps: readonly {
              readonly label: string;
              readonly run: () => Promise<unknown>;
            }[] = [
              {
                label: "interrupt",
                run: () =>
                  dynamicClient.interrupt({ id: "ses_managed_target" }),
              },
              {
                label: "closeSession",
                run: () =>
                  dynamicClient.closeSession({
                    sessionId: "ses_managed_target",
                    force: true,
                  }),
              },
              {
                label: "gc",
                run: () => dynamicClient.gc({ idleMs: 0 }),
              },
            ];

            for (const op of clientOps) {
              await assert.rejects(op.run, (error: unknown) => {
                assert.equal(isStarClientError(error), true, op.label);
                if (!isStarClientError(error)) {
                  return false;
                }
                assert.equal(error.category, "managed_forbidden", op.label);
                assert.equal(
                  error.code,
                  "MANAGED_RECURSION_FORBIDDEN",
                  op.label,
                );
                return true;
              });
            }
          } finally {
            if (previousManaged === undefined) {
              delete process.env.STAR_MANAGED;
            } else {
              process.env.STAR_MANAGED = previousManaged;
            }
          }

          for (const args of [
            ["interrupt", "ses_managed_target"],
            ["close", "ses_managed_target"],
            ["kill", "ses_managed_target"],
            ["gc"],
          ]) {
            const cliRes = await runSourceCliCommand({
              args,
              cwd: envCtx.repoDir,
              env: managedEnv,
            });
            assert.equal(cliRes.exitCode, 1, `args=${args.join(" ")}`);
            assert.equal(cliRes.stdout, "");
            const body = parseJsonStderr(cliRes.stderr);
            assert.equal(body.variant, "managedForbidden");
            assert.equal(body.data.code, "MANAGED_RECURSION_FORBIDDEN");
          }

          assert.equal(existsSync(untouchedStateDir), false);
          assert.equal(existsSync(untouchedSocket), false);
        } finally {
          rmSync(freshRoot, { recursive: true, force: true });
        }

        // Validation and pre-aborted AbortSignal checks on an isolated client.
        const freshClientRoot = mkdtempSync(
          path.join(tmpdir(), "star-invalid-"),
        );
        try {
          const untouchedStateDir = path.join(freshClientRoot, "state");
          const untouchedSocket = path.join(freshClientRoot, "daemon.sock");
          const client = createStarClient({
            env: {
              ...envCtx.env,
              STAR_STATE_DIR: untouchedStateDir,
              STAR_SOCKET_PATH: untouchedSocket,
            },
            cwd: envCtx.repoDir,
          });

          const invalidCalls: readonly (() => Promise<unknown>)[] = [
            () => client.interrupt({}),
            () => client.interrupt({ id: "." }),
            () => client.interrupt({ id: ".." }),
            () => client.interrupt({ id: "ses_a", sessionId: "ses_b" }),
            () => client.closeSession({ sessionId: "." }),
            () => client.closeSession({ sessionId: ".." }),
            () => client.gc({ idleMs: -1 }),
            () => client.gc({ idleMs: 1.5 }),
            () => client.gc({ idleMs: Number.MAX_SAFE_INTEGER + 1 }),
          ];
          for (const call of invalidCalls) {
            await assert.rejects(call, (error: unknown) => {
              assert.equal(isStarClientError(error), true);
              return isStarClientError(error)
                ? error.category === "invalid_argument"
                : false;
            });
          }

          const abortCtrl = new AbortController();
          abortCtrl.abort("caller cancelled");
          for (const call of [
            () =>
              client.interrupt({ id: "ses_any" }, { signal: abortCtrl.signal }),
            () =>
              client.closeSession(
                { sessionId: "ses_any" },
                { signal: abortCtrl.signal },
              ),
            () => client.gc({ idleMs: 0 }, { signal: abortCtrl.signal }),
          ]) {
            await assert.rejects(call, (error: unknown) => {
              assert.equal(isStarClientError(error), true);
              return isStarClientError(error)
                ? error.category === "aborted"
                : false;
            });
          }

          assert.equal(existsSync(untouchedStateDir), false);
          assert.equal(existsSync(untouchedSocket), false);
        } finally {
          rmSync(freshClientRoot, { recursive: true, force: true });
        }

        // Invalid CLI gc --idle-ms must return non-zero (usage failure exit 2), never exit 0 or 70.
        for (const args of [
          ["gc", "--idle-ms=-1"],
          ["gc", `--idle-ms=${String(Number.MAX_SAFE_INTEGER + 1)}`],
        ]) {
          const badGc = await runSourceCliCommand({
            args,
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            badGc.exitCode,
            2,
            `args=${args.join(" ")}: ${badGc.stderr}`,
          );
        }
      });
    },
  );

  void it(
    "distinguishes stopping vs settled interrupt, close retention reasons, kill equivalence, and gc via SDK and CLI",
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
              matchPrompt: "slow-interrupt-target",
              hangUntilInterrupt: true,
              interruptDelayMs: 180,
            },
            {
              matchPrompt: "fast-clean-target",
              delayMs: 15,
              resultText: "done cleanly",
            },
          ],
        });

        const client = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });

        // Unknown session/turn must surface not_found with accurate target codes.
        await assert.rejects(
          () => client.interrupt({ id: "ses_does_not_exist" }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "not_found" &&
            error.code === "TURN_OR_SESSION_NOT_FOUND",
        );
        await assert.rejects(
          () => client.interrupt({ sessionId: "ses_does_not_exist" }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "not_found" &&
            error.code === "SESSION_NOT_FOUND",
        );
        await assert.rejects(
          () => client.interrupt({ turnId: "trn_does_not_exist" }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "not_found" &&
            error.code === "TURN_NOT_FOUND",
        );
        await assert.rejects(
          () => client.closeSession({ sessionId: "ses_does_not_exist" }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "not_found" &&
            error.code === "SESSION_NOT_FOUND",
        );

        // Start a detached turn that accepts interrupt and takes ~180ms to settle.
        const invoked = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "slow-interrupt-target",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invoked.exitCode, 0, invoked.stderr);
        const invokedData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invoked.stdout).data;

        const acceptedInterrupt = await client.interrupt({
          sessionId: invokedData.sessionId,
        });
        assert.equal(acceptedInterrupt.sessionId, invokedData.sessionId);
        assert.equal(acceptedInterrupt.turnId, invokedData.turnId);
        assert.equal(
          acceptedInterrupt.status === "stopping" ||
            acceptedInterrupt.status === "interrupted",
          true,
          `Unexpected interrupt status: ${acceptedInterrupt.status}`,
        );

        // Wait via SDK polling / CLI wait until settled as interrupted, then verify repeated interrupt stays idempotently terminal.
        const waited = await runSourceCliCommand({
          args: ["wait", invokedData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waited.exitCode, 0, waited.stderr);
        const waitedData = parseJsonStdout<{
          readonly turns: readonly { readonly status: string }[];
        }>(waited.stdout).data;
        assert.equal(waitedData.turns[0]?.status, "interrupted");

        const settledInterrupt = await client.interrupt({
          turnId: invokedData.turnId,
        });
        assert.equal(settledInterrupt.status, "interrupted");
        const settledText = await runSourceCliCommand({
          args: ["interrupt", invokedData.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(settledText.exitCode, 0, settledText.stderr);
        assert.match(settledText.stdout, /stopped: status=interrupted/u);

        // Explicit keepWorktree close via SDK reports worktreeRetainedReason = "explicit_keep".
        const dirtyCloseCheck = await client.closeSession({
          sessionId: invokedData.sessionId,
          keepWorktree: true,
        });
        assert.equal(dirtyCloseCheck.session.lifecycle, "closed");
        assert.equal(dirtyCloseCheck.worktreeRetained, true);
        assert.equal(dirtyCloseCheck.worktreeRetainedReason, "explicit_keep");

        const wtPath = dirtyCloseCheck.session.workspace.worktreePath;
        assert.ok(wtPath !== undefined && existsSync(wtPath));

        // Second session with dirty uncommitted file verifies "dirty_workspace" reason on default close.
        const dirtySessionCreated = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "fast-clean-target",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(
          dirtySessionCreated.exitCode,
          0,
          dirtySessionCreated.stderr,
        );
        const dirtyData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(dirtySessionCreated.stdout).data;
        const dirtyStatusRes = await runSourceCliCommand({
          args: ["status", dirtyData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(dirtyStatusRes.exitCode, 0);
        const dirtyWt = parseJsonStdout<{
          readonly session: {
            readonly workspace: { readonly worktreePath?: string };
          };
        }>(dirtyStatusRes.stdout).data.session.workspace.worktreePath;
        assert.ok(dirtyWt !== undefined);
        mkdirSync(path.dirname(path.join(dirtyWt, "uncommitted.txt")), {
          recursive: true,
        });
        writeFileSync(path.join(dirtyWt, "uncommitted.txt"), "keep me\n");

        const dirtyClosed = await client.closeSession({
          sessionId: dirtyData.sessionId,
        });
        assert.equal(dirtyClosed.session.lifecycle, "closed");
        assert.equal(dirtyClosed.worktreeRetained, true);
        assert.equal(dirtyClosed.worktreeRetainedReason, "dirty_workspace");
        assert.equal(dirtyClosed.preservedGitRef, undefined);

        // Clean session closed via `star kill` routes through SDK and removes clean worktree.
        const killTarget = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "fast-clean-target",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(killTarget.exitCode, 0, killTarget.stderr);
        const killData = parseJsonStdout<{
          readonly sessionId: string;
        }>(killTarget.stdout).data;

        const killed = await runSourceCliCommand({
          args: ["kill", killData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(killed.exitCode, 0, killed.stderr);
        const killedPayload = parseJsonStdout<{
          readonly session: { readonly lifecycle: string };
          readonly worktreeRetained: boolean;
          readonly worktreeRetainedReason?: string;
        }>(killed.stdout).data;
        assert.equal(killedPayload.session.lifecycle, "closed");
        assert.equal(killedPayload.worktreeRetained, false);
        assert.equal(killedPayload.worktreeRetainedReason, undefined);

        // SDK gc works cleanly and honors idleMs.
        const gcResult = await client.gc({ idleMs: 0 });
        assert.equal(typeof gcResult.evictedWorkerCount, "number");
        assert.equal(Array.isArray(gcResult.removedWorktreePaths), true);
      });
    },
  );

  void it(
    "pins session interrupt targets at admission and enforces kernel dual-ID ownership across SDK, CLI, and HTTP",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const gate1File = path.join(envCtx.rootDir, "interruption-gate1.flag");
        const gate2File = path.join(envCtx.rootDir, "interruption-gate2.flag");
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
              matchPrompt: "gated-keep-running",
              waitForFileBeforeTurnStart: gate1File,
              resultText: "gated-A-finished",
            },
            {
              matchPrompt: "turn-one-fast",
              delayMs: 15,
              resultText: "turn-1-completed",
            },
            {
              matchPrompt: "turn-two-gated",
              waitForFileBeforeTurnStart: gate2File,
              resultText: "turn-2-completed",
            },
            {
              matchPrompt: "pin-turn-one",
              hangUntilInterrupt: true,
              interruptDelayMs: 60,
            },
            {
              matchPrompt: "pin-turn-two",
              delayMs: 30,
              resultText: "pin-turn-2-completed",
            },
          ],
        });

        const client = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const { client: rawDaemon } = await ensureDaemonClient({
          env: envCtx.env,
        });

        // 1. Start gated turn A on session A.
        const invA = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "gated-keep-running",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invA.exitCode, 0, invA.stderr);
        const dataA = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invA.stdout).data;

        // 2. Complete turn B1 on session B, and create an empty session E with zero turns.
        const invB = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "turn-one-fast",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invB.exitCode, 0, invB.stderr);
        const dataB = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invB.stdout).data;

        const createdEmpty = await runSourceCliCommand({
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
        assert.equal(createdEmpty.exitCode, 0, createdEmpty.stderr);
        const sesEmpty = parseJsonStdout<{
          readonly sessionId: string;
        }>(createdEmpty.stdout).data.sessionId;

        // 3. Invalid & mismatched dual-ID / empty-session / session-route attacks must reject and leave turnA running.
        for (const missingId of ["nosuchsession", "trn_does_not_exist"]) {
          const cliNotFoundDual = await runSourceCliCommand({
            args: ["interrupt", missingId, "--turn", dataA.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliNotFoundDual.exitCode, 1, `missingId=${missingId}`);
          const notFoundErr = parseJsonStderr(cliNotFoundDual.stderr);
          assert.equal(
            notFoundErr.variant,
            "notFound",
            `missingId=${missingId}`,
          );
          assert.equal(
            notFoundErr.data.id,
            missingId,
            `missingId=${missingId}`,
          );

          await assert.rejects(
            () =>
              client.interrupt({
                id: missingId,
                turnId: dataA.turnId,
              }),
            (error: unknown) =>
              isStarClientError(error) &&
              error.category === "not_found" &&
              error.code === "TURN_OR_SESSION_NOT_FOUND",
          );

          const rawNotFoundRes = await rawDaemon.v1.interrupt.$post({
            json: {
              id: missingId,
              turnId: dataA.turnId,
            },
          });
          assert.equal(rawNotFoundRes.status, 404);
        }

        await assert.rejects(
          () =>
            client.interrupt({
              sessionId: "nosuchsession",
              turnId: dataA.turnId,
            }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "not_found" &&
            error.code === "SESSION_NOT_FOUND",
        );

        for (const validTargetId of [dataA.sessionId, dataA.turnId]) {
          const cliMissingTurn = await runSourceCliCommand({
            args: ["interrupt", validTargetId, "--turn", "trn_does_not_exist"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliMissingTurn.exitCode, 1);
          const missingTurnErr = parseJsonStderr(cliMissingTurn.stderr);
          assert.equal(missingTurnErr.variant, "notFound");
          assert.equal(missingTurnErr.data.id, "trn_does_not_exist");

          await assert.rejects(
            () =>
              client.interrupt({
                id: validTargetId,
                turnId: "trn_does_not_exist",
              }),
            (error: unknown) =>
              isStarClientError(error) &&
              error.category === "not_found" &&
              error.code === "TURN_NOT_FOUND",
          );
        }
        await assert.rejects(
          () =>
            client.interrupt({
              sessionId: dataA.sessionId,
              turnId: "trn_does_not_exist",
            }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "not_found" &&
            error.code === "TURN_NOT_FOUND",
        );

        for (const wrongSessionId of [dataB.sessionId, sesEmpty]) {
          const cliMismatch = await runSourceCliCommand({
            args: ["interrupt", wrongSessionId, "--turn", dataA.turnId],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(cliMismatch.exitCode, 1);
          const mismatchErr = parseJsonStderr(cliMismatch.stderr);
          assert.equal(mismatchErr.variant, "conflict");
          assert.equal(mismatchErr.data.code, "TURN_SESSION_MISMATCH");

          await assert.rejects(
            () =>
              client.interrupt({
                id: wrongSessionId,
                turnId: dataA.turnId,
              }),
            (error: unknown) =>
              isStarClientError(error) &&
              error.category === "state_conflict" &&
              error.code === "TURN_SESSION_MISMATCH",
          );

          await assert.rejects(
            () =>
              client.interrupt({
                sessionId: wrongSessionId,
                turnId: dataA.turnId,
              }),
            (error: unknown) =>
              isStarClientError(error) &&
              error.category === "state_conflict" &&
              error.code === "TURN_SESSION_MISMATCH",
          );
        }

        // Same valid turnId passed via both `id` and `turnId` succeeds identically across CLI, SDK, and HTTP.
        const cliSameTurn = await runSourceCliCommand({
          args: ["interrupt", dataB.turnId, "--turn", dataB.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliSameTurn.exitCode, 0, cliSameTurn.stderr);
        assert.equal(
          parseJsonStdout<{ readonly turnId: string }>(cliSameTurn.stdout).data
            .turnId,
          dataB.turnId,
        );
        const sdkSameTurn = await client.interrupt({
          id: dataB.turnId,
          turnId: dataB.turnId,
        });
        assert.equal(sdkSameTurn.turnId, dataB.turnId);
        assert.equal(sdkSameTurn.status, "completed");
        const rawSameTurn = await rawDaemon.v1.interrupt.$post({
          json: {
            id: dataB.turnId,
            turnId: dataB.turnId,
          },
        });
        assert.equal(rawSameTurn.status, 200);

        // Two distinct valid turnIds return 409 state_conflict (TARGET_MISMATCH) identically across CLI, SDK, and HTTP.
        const cliTurnMismatch = await runSourceCliCommand({
          args: ["interrupt", dataB.turnId, "--turn", dataA.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliTurnMismatch.exitCode, 1);
        const cliTurnMismatchErr = parseJsonStderr(cliTurnMismatch.stderr);
        assert.equal(cliTurnMismatchErr.variant, "conflict");
        assert.equal(cliTurnMismatchErr.data.code, "TARGET_MISMATCH");

        await assert.rejects(
          () =>
            client.interrupt({
              id: dataB.turnId,
              turnId: dataA.turnId,
            }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "state_conflict" &&
            error.code === "TARGET_MISMATCH",
        );

        const rawTurnMismatch = await rawDaemon.v1.interrupt.$post({
          json: {
            id: dataB.turnId,
            turnId: dataA.turnId,
          },
        });
        assert.equal(rawTurnMismatch.status, 409);

        const cliEmptyInt = await runSourceCliCommand({
          args: ["interrupt", sesEmpty],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliEmptyInt.exitCode, 1);
        assert.equal(
          parseJsonStderr(cliEmptyInt.stderr).data.code,
          "NO_ACTIVE_TURN",
        );
        await assert.rejects(
          () => client.interrupt({ sessionId: sesEmpty }),
          (error: unknown) =>
            isStarClientError(error) &&
            error.category === "state_conflict" &&
            error.code === "NO_ACTIVE_TURN",
        );

        // Passing a turnId to POST /v1/sessions/:sessionId/interrupt must reject (not fall back to interruptByTarget).
        const wrongRouteRes = await rawDaemon.v1.sessions[
          ":sessionId"
        ].interrupt.$post({
          param: { sessionId: dataA.turnId },
        });
        assert.equal(wrongRouteRes.status, 404);

        // POST /v1/interrupt with empty body rejects 400.
        const emptyRpcRes = await rawDaemon.v1.interrupt.$post({ json: {} });
        assert.equal(emptyRpcRes.status, 400);

        // Confirm turnA is still running, then release gate and observe normal completion.
        const stillRunning = await client.getTurnStatus({
          turnId: dataA.turnId,
        });
        assert.equal(stillRunning.turn.status, "running");
        writeFileSync(gate1File, "release\n", "utf8");

        const waitA1 = await runSourceCliCommand({
          args: ["wait", dataA.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitA1.exitCode, 0, waitA1.stderr);
        const waitA1Data = parseJsonStdout<{
          readonly turns: readonly {
            readonly status: string;
            readonly resultText?: string;
          }[];
        }>(waitA1.stdout).data;
        assert.equal(waitA1Data.turns[0]?.status, "completed");
        assert.equal(waitA1Data.turns[0]?.resultText, "gated-A-finished");

        // 4. Targeting an old completed turn while a new turn runs on the SAME session leaves the new turn untouched.
        const sendA2 = await runSourceCliCommand({
          args: ["send", "--detach", dataA.sessionId, "-p", "turn-two-gated"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendA2.exitCode, 0, sendA2.stderr);
        const turnA2Id = parseJsonStdout<{ readonly turnId: string }>(
          sendA2.stdout,
        ).data.turnId;

        const oldTurnInt = await runSourceCliCommand({
          args: ["interrupt", dataA.sessionId, "--turn", dataA.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(oldTurnInt.exitCode, 0, oldTurnInt.stderr);
        const oldIntData = parseJsonStdout<{
          readonly turnId: string;
          readonly status: string;
        }>(oldTurnInt.stdout).data;
        assert.equal(oldIntData.turnId, dataA.turnId);
        assert.equal(oldIntData.status, "completed");

        const a2StillRunning = await client.getTurnStatus({ turnId: turnA2Id });
        assert.equal(a2StillRunning.turn.status, "running");
        writeFileSync(gate2File, "release\n", "utf8");
        const waitA2 = await runSourceCliCommand({
          args: ["wait", turnA2Id],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitA2.exitCode, 0, waitA2.stderr);
        assert.equal(
          parseJsonStdout<{
            readonly turns: readonly {
              readonly status: string;
              readonly resultText?: string;
            }[];
          }>(waitA2.stdout).data.turns[0]?.resultText,
          "turn-2-completed",
        );

        // 5. Session interrupt pins current turn T1; follow-up T2 is never harmed.
        const invPin = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "pin-turn-one",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invPin.exitCode, 0, invPin.stderr);
        const pinData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invPin.stdout).data;

        const pinnedResp = await client.interrupt({
          sessionId: pinData.sessionId,
        });
        assert.equal(pinnedResp.turnId, pinData.turnId);

        const waitPin1 = await runSourceCliCommand({
          args: ["wait", pinData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitPin1.exitCode, 0, waitPin1.stderr);

        const sendPin2 = await runSourceCliCommand({
          args: ["send", pinData.sessionId, "-p", "pin-turn-two"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sendPin2.exitCode, 0, sendPin2.stderr);
        assert.equal(
          parseJsonStdout<{ readonly resultText?: string }>(sendPin2.stdout)
            .data.resultText,
          "pin-turn-2-completed",
        );

        for (const sid of [
          dataA.sessionId,
          dataB.sessionId,
          sesEmpty,
          pinData.sessionId,
        ]) {
          await client.closeSession({ sessionId: sid });
        }
      });
    },
  );

  void it(
    "force-closes an exclusive ACP worker while sibling session B continues running undisturbed",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const gateBFile = path.join(envCtx.rootDir, "acp-shared-gateB.flag");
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
              matchPrompt: "acp-a-ignore-interrupt",
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
            },
            {
              matchPrompt: "acp-b-gated-survive",
              waitForFileBeforeTurnComplete: gateBFile,
              resultText: "B-completed-intact",
            },
          ],
        });

        const client = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const { client: rawDaemon } = await ensureDaemonClient({
          env: envCtx.env,
        });

        const invA = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "acp-a-ignore-interrupt",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invA.exitCode, 0, invA.stderr);
        const dataA = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invA.stdout).data;

        const invB = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "acp-b-gated-survive",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invB.exitCode, 0, invB.stderr);
        const dataB = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invB.stdout).data;

        // Confirm each turn is hosted on its own exclusive mcode worker process.
        let lastMcodeDiag: unknown;
        const mcodePids = await waitFor(async () => {
          const res = await rawDaemon.diagnostics.$get();
          if (res.status !== 200) return undefined;
          const diag = await res.json();
          lastMcodeDiag = diag.workerPool.managedProcesses;
          const procs = diag.workerPool.managedProcesses.filter(
            (p) => p.harness === "mcode" && p.activeSessions === 1,
          );
          return procs.length === 2 ? procs.map((p) => p.pid) : undefined;
        }).catch(async (error: unknown) => {
          const ta = await client.getTurnStatus({ turnId: dataA.turnId });
          const tb = await client.getTurnStatus({ turnId: dataB.turnId });
          throw new Error(
            `${error instanceof Error ? error.message : String(error)} | mcode diag=${JSON.stringify(lastMcodeDiag)} | ta=${ta.turn.status}:${JSON.stringify(ta.turn.error)} | tb=${tb.turn.status}:${JSON.stringify(tb.turn.error)}`,
          );
        });
        assert.equal(new Set(mcodePids).size, 2);
        for (const pid of mcodePids) {
          assert.equal(isPidAlive(pid), true);
        }

        const statusA0 = await client.getSessionStatus({
          sessionId: dataA.sessionId,
        });
        const wtA = statusA0.session.workspace.worktreePath;
        assert.ok(wtA !== undefined && existsSync(wtA));

        // 1. Gentle interrupt of A leaves B running.
        const intA = await client.interrupt({ sessionId: dataA.sessionId });
        assert.equal(intA.turnId, dataA.turnId);
        const statusBStillRunning = await client.getTurnStatus({
          turnId: dataB.turnId,
        });
        assert.equal(statusBStillRunning.turn.status, "running");

        // 2. CLI `kill` on A stops only A's exclusive worker while B keeps running undisturbed.
        const cliKillA = await runSourceCliCommand({
          args: ["kill", dataA.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliKillA.exitCode, 0, cliKillA.stderr);

        const statusAAfterKill = await client.getSessionStatus({
          sessionId: dataA.sessionId,
        });
        assert.equal(statusAAfterKill.session.lifecycle, "aborted");
        assert.equal(
          statusAAfterKill.session.workspace.worktreeRetained,
          false,
        );
        assert.equal(
          (await client.getTurnStatus({ turnId: dataB.turnId })).turn.status,
          "running",
        );

        // 3. Release B's gate -> B completes cleanly with full result.
        writeFileSync(gateBFile, "go\n", "utf8");
        const waitB = await runSourceCliCommand({
          args: ["wait", dataB.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitB.exitCode, 0, waitB.stderr);
        const waitBData = parseJsonStdout<{
          readonly turns: readonly {
            readonly status: string;
            readonly resultText?: string;
          }[];
        }>(waitB.stdout).data;
        assert.equal(waitBData.turns[0]?.status, "completed");
        assert.equal(waitBData.turns[0]?.resultText, "B-completed-intact");

        // 4. Both exclusive mcode workers are gone once B closes.
        await client.closeSession({ sessionId: dataB.sessionId });
        for (const pid of mcodePids) {
          assert.equal(isPidAlive(pid), false);
        }
      });
    },
  );

  const backgroundTarget = {
    harness: "opencode",
    model: "acme/shared-model",
    workspace: "inherit",
    timeoutMs: 10_000,
  } as const;

  void it(
    "keeps an OpenCode background shell busy across replies and records its automatic continuation without another prompt",
    { timeout: 30_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const wake = path.join(ctx.rootDir, "wake");
        const promptLogPath = path.join(ctx.rootDir, "prompts");
        writeMockOpenCodeSharedBinary({
          binDir: ctx.binDir,
          gateBFile: wake,
          interruptLogPath: path.join(ctx.rootDir, "interrupts"),
          promptLogPath,
        });
        const client = createStarClient({ env: ctx.env, cwd: ctx.repoDir });
        const { turn: first } = await client.invokeAndWait({
          ...backgroundTarget,
          prompt: "oc-background-shell",
        });
        const { sessionId } = first;
        assert.equal(first.status, "completed");
        assert.equal(first.replyDeliveryStatus, "delivered");
        assert.equal(first.resultText, "waiting");
        assert.ok(first.endedAt);

        const busy = await client.getSessionStatus({ sessionId });
        assert.equal(busy.session.summaryStatus, "running");
        const next = busy.latestTurn;
        assert.ok(next);
        assert.equal(next.backgroundOfTurnId, first.turnId);
        assert.equal(next.promptText, undefined);
        assert.equal(next.status, "running");
        await assert.rejects(
          client.sendTurn({ sessionId, prompt: "must not overlap" }),
          { code: "ACTIVE_TURN_RUNNING" },
        );
        await assert.rejects(client.closeSession({ sessionId }), {
          code: "ACTIVE_TURN_RUNNING",
        });

        writeFileSync(wake, "done");
        const wait = await client.waitForTurns({
          ids: [next.turnId],
          timeoutMs: 10_000,
        });
        assert.equal(wait.turns[0]?.status, "completed");
        assert.equal(wait.turns[0]?.resultText, "ready");
        assert.equal(wait.turns[0]?.replyDeliveryStatus, "delivered");
        const { turn } = await client.getTurnStatus({ turnId: first.turnId });
        assert.equal(turn.resultText, first.resultText);
        assert.equal(turn.endedAt, first.endedAt);
        const idle = await client.getSessionStatus({ sessionId });
        assert.equal(idle.session.summaryStatus, "idle");
        assert.equal(idle.session.turnCount, 2);
        assert.equal(idle.transcriptGapsCount, 0);
        const turns = await client.listTurns({ sessionId });
        assert.equal(turns.items[1]?.backgroundOfTurnId, first.turnId);
        assert.equal(turns.items[1]?.hasPromptText, false);
        const tools = await client.listToolCalls({ sessionId });
        assert.equal(tools.items.length, 2);
        const write = await client.getToolCall({
          sessionId,
          toolCallId: "call_sh_write",
        });
        assert.equal(write.turnId, next.turnId);
        assert.match(write.input.contentText ?? "", /date > completed\.txt/u);
        assert.equal(
          readFileSync(promptLogPath, "utf8"),
          "oc-background-shell\n",
        );
        await client.closeSession({ sessionId });
      });
    },
  );

  void it(
    "recovers separate replies when the SSE disconnect spans two OpenCode background shell executions",
    { timeout: 30_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        writeMockOpenCodeSharedBinary({
          binDir: ctx.binDir,
          gateBFile: path.join(ctx.rootDir, "wake"),
          interruptLogPath: path.join(ctx.rootDir, "interrupts"),
        });
        const client = createStarClient({ env: ctx.env, cwd: ctx.repoDir });
        const { turn: first } = await client.invokeAndWait({
          ...backgroundTarget,
          prompt: "oc-background-reconnect",
        });
        const { sessionId } = first;
        assert.equal(first.resultText, "waiting");
        const second = (await client.getSessionStatus({ sessionId }))
          .latestTurn;
        assert.equal(second?.backgroundOfTurnId, first.turnId);
        const result = await client.waitForTurns({
          ids: [second.turnId],
          timeoutMs: 10_000,
        });
        assert.equal(result.turns[0]?.resultText, "ready");
        await client.closeSession({ sessionId });
      });
    },
  );

  void it(
    "ignores prior idle markers when reconnecting before a queued follow-up reaches native history",
    { timeout: 30_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const gateBFile = path.join(ctx.rootDir, "next");
        writeMockOpenCodeSharedBinary({
          binDir: ctx.binDir,
          gateBFile,
          interruptLogPath: path.join(ctx.rootDir, "interrupts"),
        });
        const client = createStarClient({ env: ctx.env, cwd: ctx.repoDir });
        const { turn: first } = await client.invokeAndWait({
          ...backgroundTarget,
          prompt: "oc-background-reconnect",
        });
        const sessionId = first.sessionId;
        const previous = (await client.getSessionStatus({ sessionId }))
          .latestTurn!;
        await client.waitForTurns({
          ids: [previous.turnId],
          timeoutMs: 10_000,
        });
        const { turn: sent } = await client.sendTurn({
          sessionId,
          prompt: "oc-queued-before-delivery",
        });
        try {
          const status = await waitFor(async () => {
            const { turn } = await client.getTurnStatus({
              turnId: sent.turnId,
            });
            return turn.status === "unknown" || turn.status === "completed"
              ? turn.status
              : undefined;
          });
          assert.equal(status, "unknown");
          await assert.rejects(
            client.sendTurn({ sessionId, prompt: "overlap" }),
            { code: "ACTIVE_TURN_RUNNING" },
          );
        } finally {
          writeFileSync(gateBFile, "deliver");
        }
        const completed = await waitFor(async () => {
          const { turn } = await client.getTurnStatus({ turnId: sent.turnId });
          return turn.status === "completed" ? turn : undefined;
        });
        assert.equal(completed.resultText, "new reply");
        await client.closeSession({ sessionId });
      });
    },
  );

  void it(
    "starts a continuation only for OpenCode background shells still awaiting delivery at the end of each execution",
    { timeout: 30_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (ctx) => {
        const wake = path.join(ctx.rootDir, "wake");
        writeMockOpenCodeSharedBinary({
          binDir: ctx.binDir,
          gateBFile: wake,
          interruptLogPath: path.join(ctx.rootDir, "interrupts"),
        });
        const client = createStarClient({ env: ctx.env, cwd: ctx.repoDir });
        const { turn: early } = await client.invokeAndWait({
          ...backgroundTarget,
          prompt: "oc-background-early",
        });
        assert.equal(early.resultText, "ready");
        const { session } = await client.getSessionStatus({
          sessionId: early.sessionId,
        });
        assert.equal(session.summaryStatus, "idle");
        assert.equal(session.turnCount, 1);
        await client.closeSession({ sessionId: early.sessionId });

        const { turn: first } = await client.invokeAndWait({
          ...backgroundTarget,
          prompt: "oc-background-multi",
        });
        const { sessionId } = first;
        assert.equal(first.resultText, "waiting");
        const second = (await client.listTurns({ sessionId })).items[1];
        assert.equal(second?.backgroundOfTurnId, first.turnId);
        const fast = await client.waitForTurns({
          ids: [second.turnId],
          timeoutMs: 10_000,
        });
        assert.equal(fast.turns[0]?.resultText, "fast");
        const { latestTurn } = await client.getSessionStatus({ sessionId });
        assert.equal(latestTurn?.status, "running");
        assert.equal(latestTurn.backgroundOfTurnId, second.turnId);
        writeFileSync(wake, "done");
        const slow = await client.waitForTurns({
          ids: [latestTurn.turnId],
          timeoutMs: 10_000,
        });
        assert.equal(slow.turns[0]?.resultText, "ready");
        const idle = await client.getSessionStatus({ sessionId });
        assert.equal(idle.session.summaryStatus, "idle");
        assert.equal(idle.session.turnCount, 3);
        await client.closeSession({ sessionId });
      });
    },
  );

  for (const prompt of [
    "oc-background-quiet",
    "oc-background-shell",
    "oc-background-cancel-all",
  ]) {
    void it(
      `interrupts the pending OpenCode background shell by turn ID (${prompt})`,
      { timeout: 30_000 },
      async (t) => {
        await withIsolatedTestEnv(t, {}, async (ctx) => {
          const interruptLogPath = path.join(ctx.rootDir, "interrupts");
          writeMockOpenCodeSharedBinary({
            binDir: ctx.binDir,
            gateBFile: path.join(ctx.rootDir, "wake"),
            interruptLogPath,
          });
          const client = createStarClient({ env: ctx.env, cwd: ctx.repoDir });
          const { turn: first } = await client.invokeAndWait({
            ...backgroundTarget,
            prompt,
          });
          const { sessionId } = first;
          const late = await client.interrupt({ turnId: first.turnId });
          assert.equal(late.status, "completed");
          assert.equal(existsSync(interruptLogPath), false);
          const { latestTurn } = await client.getSessionStatus({ sessionId });
          assert.equal(latestTurn?.status, "running");
          await client.interrupt({ turnId: latestTurn.turnId });
          const result = await client.waitForTurns({
            ids: [latestTurn.turnId],
            timeoutMs: 10_000,
          });
          assert.equal(result.turns[0]?.status, "interrupted");
          if (prompt === "oc-background-cancel-all") {
            assert.equal(result.turns[0].resultText, "Stopping the jobs");
            assert.equal(result.turns[0].replyDeliveryStatus, "delivered");
          } else {
            assert.equal(result.turns[0].replyDeliveryStatus, "no_reply_body");
          }
          const cancelled = readFileSync(interruptLogPath + ".cancel", "utf8")
            .trim()
            .split("\n");
          assert.deepEqual(
            cancelled.sort(),
            prompt === "oc-background-cancel-all"
              ? ["sh_fast", "sh_sleep"]
              : ["sh_sleep"],
          );
          const { turn } = await client.getTurnStatus({ turnId: first.turnId });
          assert.equal(turn.status, "completed");
          assert.equal(turn.resultText, "waiting");
          await client.closeSession({ sessionId });
        });
      },
    );
  }

  void it(
    "force-closes an exclusive OpenCode server while sibling session B continues running undisturbed and limits gentle cancel to A",
    { timeout: 60_000 },
    async (t) => {
      const ocRoot = mkdtempSync(path.join(tmpdir(), "star-oc-mock-"));
      try {
        const binDir = path.join(ocRoot, "bin");
        mkdirSync(binDir, { recursive: true });
        const gateBFile = path.join(ocRoot, "oc-gateB.flag");
        const interruptLogPath = path.join(ocRoot, "oc-interrupt-log.json");
        writeMockOpenCodeSharedBinary({
          binDir,
          gateBFile,
          interruptLogPath,
        });

        await withIsolatedTestEnv(
          t,
          {
            extraEnv: {
              PATH: `${binDir}:${process.env.PATH ?? ""}`,
            },
          },
          async (envCtx) => {
            const client = createStarClient({
              env: envCtx.env,
              cwd: envCtx.repoDir,
            });
            const { client: rawDaemon } = await ensureDaemonClient({
              env: envCtx.env,
            });

            const invA = await runSourceCliCommand({
              args: [
                "invoke",
                "--detach",
                "--harness",
                "opencode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "worktree",
                "-p",
                "oc-a-ignore-interrupt",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(invA.exitCode, 0, invA.stderr);
            const dataA = parseJsonStdout<{
              readonly sessionId: string;
              readonly turnId: string;
            }>(invA.stdout).data;

            const invB = await runSourceCliCommand({
              args: [
                "invoke",
                "--detach",
                "--harness",
                "opencode",
                "--model",
                "acme/shared-model",
                "--workspace",
                "worktree",
                "-p",
                "oc-b-gated-survive",
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(invB.exitCode, 0, invB.stderr);
            const dataB = parseJsonStdout<{
              readonly sessionId: string;
              readonly turnId: string;
            }>(invB.stdout).data;

            let lastOcDiag: unknown;
            const ocPids = await waitFor(async () => {
              const res = await rawDaemon.diagnostics.$get();
              if (res.status !== 200) return undefined;
              const diag = await res.json();
              lastOcDiag = diag.workerPool.managedProcesses;
              const procs = diag.workerPool.managedProcesses.filter(
                (p) => p.harness === "opencode" && p.activeSessions === 1,
              );
              return procs.length === 2 ? procs.map((p) => p.pid) : undefined;
            }).catch(async (error: unknown) => {
              const ta = await client.getTurnStatus({ turnId: dataA.turnId });
              const tb = await client.getTurnStatus({ turnId: dataB.turnId });
              throw new Error(
                `${error instanceof Error ? error.message : String(error)} | oc diag=${JSON.stringify(lastOcDiag)} | ta=${ta.turn.status}:${JSON.stringify(ta.turn.error)} | tb=${tb.turn.status}:${JSON.stringify(tb.turn.error)}`,
              );
            });
            assert.equal(new Set(ocPids).size, 2);
            for (const pid of ocPids) {
              assert.equal(isPidAlive(pid), true);
            }

            const wtA = (
              await client.getSessionStatus({ sessionId: dataA.sessionId })
            ).session.workspace.worktreePath;
            assert.ok(wtA !== undefined && existsSync(wtA));

            // Gentle interrupt only hits A's native session, never B.
            await client.interrupt({ sessionId: dataA.sessionId });
            assert.equal(
              (await client.getTurnStatus({ turnId: dataB.turnId })).turn
                .status,
              "running",
            );
            const interruptLog = JSON.parse(
              readFileSync(interruptLogPath, "utf8"),
            ) as readonly { readonly promptText: string }[];
            assert.equal(interruptLog.length > 0, true);
            assert.equal(
              interruptLog.every(
                (entry) => entry.promptText === "oc-a-ignore-interrupt",
              ),
              true,
            );

            // Force-close on A terminates only A's exclusive opencode serve while B stays running.
            const closedA = await client.closeSession({
              sessionId: dataA.sessionId,
              force: true,
            });
            assert.equal(closedA.session.lifecycle, "aborted");
            assert.equal(
              (await client.getTurnStatus({ turnId: dataB.turnId })).turn
                .status,
              "running",
            );

            // Release B -> B succeeds cleanly.
            writeFileSync(gateBFile, "go\n", "utf8");
            const waitB = await runSourceCliCommand({
              args: ["wait", dataB.turnId],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            });
            assert.equal(waitB.exitCode, 0, waitB.stderr);
            assert.equal(
              parseJsonStdout<{
                readonly turns: readonly {
                  readonly status: string;
                  readonly resultText?: string;
                }[];
              }>(waitB.stdout).data.turns[0]?.resultText,
              "OC-B-survived",
            );
            await client.closeSession({ sessionId: dataB.sessionId });
          },
        );
      } finally {
        rmSync(ocRoot, { recursive: true, force: true });
      }
    },
  );

  void it(
    "requires verified OS process identity before force-stopping unknown turns and never kills recycled PIDs",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        // Spawn unrelated background processes whose PIDs are referenced with stale/missing identity,
        // plus an exclusively owned unknown worker whose genuine identity IS killed on close --force.
        const unrelated1 = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 10000)"],
          { detached: true, stdio: "ignore" },
        );
        const unrelated2 = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 10000)"],
          { detached: true, stdio: "ignore" },
        );
        const exclusiveUnknownWorker = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 10000)"],
          { detached: true, stdio: "ignore" },
        );
        const pid1 = unrelated1.pid!;
        const pid2 = unrelated2.pid!;
        const pid3 = exclusiveUnknownWorker.pid!;
        const stateDir = envCtx.env.STAR_STATE_DIR!;
        const dbPath = path.join(stateDir, "star.sqlite");

        try {
          const storage = new StarStorage({
            dbPath,
            stateDir,
            nodeId: envCtx.env.STAR_NODE_NAME ?? "test-node",
          });
          let sesRecycledId: string;
          let sesNoIdentityId: string;
          let sesExclusiveId: string;
          try {
            const create1 = storage.acceptInvoke({
              requestHash: "req_recycled_1",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                repoRoot: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "recycled-pid-turn",
              archiveMode: "local_only",
            });
            assert.equal(create1.kind, "accepted");
            if (create1.kind !== "accepted") return;
            sesRecycledId = create1.session.sessionId;

            const create2 = storage.acceptInvoke({
              requestHash: "req_no_ident_2",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                repoRoot: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "missing-identity-turn",
              archiveMode: "local_only",
            });
            assert.equal(create2.kind, "accepted");
            if (create2.kind !== "accepted") return;
            sesNoIdentityId = create2.session.sessionId;

            const create3 = storage.acceptInvoke({
              requestHash: "req_exclusive_3",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                repoRoot: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "exclusive-unknown-turn",
              archiveMode: "local_only",
            });
            assert.equal(create3.kind, "accepted");
            if (create3.kind !== "accepted") return;
            sesExclusiveId = create3.session.sessionId;

            storage.attachTurnWorkerProcess(create1.turn.turnId, pid1, pid1, {
              startTicks: 999_999_999,
            });
            storage.attachTurnWorkerProcess(create2.turn.turnId, pid2, pid2, {
              skipStartTicksLookup: true,
            });
            storage.attachTurnWorkerProcess(create3.turn.turnId, pid3, pid3);
            storage.reconcileInflightTurnsOnStartup();
          } finally {
            storage.close();
          }

          const client = createStarClient({
            env: envCtx.env,
            cwd: envCtx.repoDir,
          });

          // Recycled PID (`startTicks` mismatch) settles safely without signaling unrelated pid1.
          const recycledClosed = await client.closeSession({
            sessionId: sesRecycledId,
            force: true,
          });
          assert.equal(recycledClosed.session.lifecycle, "closed");
          assert.equal(isPidAlive(pid1), true);

          // Missing `startTicks` on a live PID refuses force-close without signaling unrelated pid2.
          await assert.rejects(
            () =>
              client.closeSession({ sessionId: sesNoIdentityId, force: true }),
            (error: unknown) =>
              isStarClientError(error) &&
              error.category === "state_conflict" &&
              error.code === "ACTIVE_TURN_UNCONFIRMED",
          );
          const unconfirmedDetail = await client.getSessionStatus({
            sessionId: sesNoIdentityId,
          });
          assert.equal(unconfirmedDetail.session.lifecycle, "open");
          assert.equal(isPidAlive(pid2), true);

          // Genuine exclusive unknown worker with verified identity is force-stopped cleanly.
          const closedExclusive = await client.closeSession({
            sessionId: sesExclusiveId,
            force: true,
          });
          assert.equal(closedExclusive.session.lifecycle, "aborted");
          // Wait briefly for the test runner itself to reap the child process it spawned.
          assert.equal(
            await waitFor(() => (!isPidAlive(pid3) ? true : undefined), 2000),
            true,
          );
        } finally {
          for (const p of [pid1, pid2, pid3]) {
            try {
              process.kill(-p, "SIGKILL");
            } catch {
              // Already dead.
            }
          }
        }
      });
    },
  );

  void it(
    "reverifies stale unknown turns on PID reuse instead of falsely refusing force-close",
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
              matchPrompt: "stale-pid-ignore-interrupt",
              hangUntilInterrupt: true,
              ignoreInterrupt: true,
            },
          ],
        });

        const client = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const { client: rawDaemon } = await ensureDaemonClient({
          env: envCtx.env,
        });

        // A. Running turn whose live worker PID happens to match a stale unknown row from a dead predecessor.
        const invLive = await runSourceCliCommand({
          args: [
            "invoke",
            "--detach",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "stale-pid-ignore-interrupt",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invLive.exitCode, 0, invLive.stderr);
        const liveData = parseJsonStdout<{
          readonly sessionId: string;
          readonly turnId: string;
        }>(invLive.stdout).data;

        const livePid = await waitFor(async () => {
          const res = await rawDaemon.diagnostics.$get();
          if (res.status !== 200) return undefined;
          const diag = await res.json();
          const procs = diag.workerPool.managedProcesses.filter(
            (p) => p.harness === "mcode" && p.activeSessions === 1,
          );
          return procs.length === 1 ? procs[0]?.pid : undefined;
        });

        const stateDir = envCtx.env.STAR_STATE_DIR!;
        const dbPath = path.join(stateDir, "star.sqlite");
        const exclusiveUnknownPidHolder = spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 10000)"],
          { detached: true, stdio: "ignore" },
        );
        const unknownPid = exclusiveUnknownPidHolder.pid!;

        try {
          let staleTurnForRunningId: string;
          let staleTurnForUnknownId: string;
          let liveUnknownSessionId: string;

          const storage = new StarStorage({
            dbPath,
            stateDir,
            nodeId: envCtx.env.STAR_NODE_NAME ?? "test-node",
          });
          try {
            const createStaleForRunning = storage.acceptInvoke({
              requestHash: "req_stale_pid_running",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                repoRoot: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "stale-predecessor-running",
              archiveMode: "local_only",
            });
            const createStaleForUnknown = storage.acceptInvoke({
              requestHash: "req_stale_pid_unknown",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                repoRoot: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "stale-predecessor-unknown",
              archiveMode: "local_only",
            });
            const createLiveUnknown = storage.acceptInvoke({
              requestHash: "req_live_unknown",
              requestedTarget: { harness: "mcode", model: "acme/shared-model" },
              effortSelection: "harness_default",
              workspace: {
                mode: "inherit",
                requestedCwd: envCtx.repoDir,
                effectiveCwd: envCtx.repoDir,
                repoRoot: envCtx.repoDir,
                keepWorktree: false,
                worktreeRetained: false,
              },
              prompt: "live-unknown-target",
              archiveMode: "local_only",
            });
            assert.equal(createStaleForRunning.kind, "accepted");
            assert.equal(createStaleForUnknown.kind, "accepted");
            assert.equal(createLiveUnknown.kind, "accepted");
            if (
              createStaleForRunning.kind !== "accepted" ||
              createStaleForUnknown.kind !== "accepted" ||
              createLiveUnknown.kind !== "accepted"
            ) {
              return;
            }

            staleTurnForRunningId = createStaleForRunning.turn.turnId;
            staleTurnForUnknownId = createStaleForUnknown.turn.turnId;
            liveUnknownSessionId = createLiveUnknown.session.sessionId;

            storage.attachTurnWorkerProcess(
              staleTurnForRunningId,
              livePid,
              livePid,
            );
            storage.reconcileStartupTurn(staleTurnForRunningId);
            storage.attachTurnWorkerProcess(
              staleTurnForRunningId,
              livePid,
              livePid,
              { startTicks: 999_999_999 },
            );

            storage.attachTurnWorkerProcess(
              staleTurnForUnknownId,
              unknownPid,
              unknownPid,
            );
            storage.attachTurnWorkerProcess(
              createLiveUnknown.turn.turnId,
              unknownPid,
              unknownPid,
            );
            storage.reconcileStartupTurn(staleTurnForUnknownId);
            storage.reconcileStartupTurn(createLiveUnknown.turn.turnId);
            storage.attachTurnWorkerProcess(
              staleTurnForUnknownId,
              unknownPid,
              unknownPid,
              { startTicks: 999_999_999 },
            );
          } finally {
            storage.close();
          }

          const closedLive = await client.closeSession({
            sessionId: liveData.sessionId,
            force: true,
          });
          assert.equal(closedLive.session.lifecycle, "aborted");
          assert.equal(isPidAlive(livePid), false);
          const reverifiedStaleRunning = await client.getTurnStatus({
            turnId: staleTurnForRunningId,
          });
          assert.equal(reverifiedStaleRunning.turn.status, "lost");

          const closedUnknown = await client.closeSession({
            sessionId: liveUnknownSessionId,
            force: true,
          });
          assert.equal(closedUnknown.session.lifecycle, "aborted");
          // Wait briefly for the test runner itself to reap the child process it spawned.
          assert.equal(
            await waitFor(
              () => (!isPidAlive(unknownPid) ? true : undefined),
              2000,
            ),
            true,
          );
          const reverifiedStaleUnknown = await client.getTurnStatus({
            turnId: staleTurnForUnknownId,
          });
          assert.equal(reverifiedStaleUnknown.turn.status, "lost");
        } finally {
          try {
            process.kill(-unknownPid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
      });
    },
  );

  void it(
    "reclaims retained closed/orphan worktrees even under high idleMs while only evicting expired idle workers",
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
              matchPrompt: "gc-threshold-check",
              delayMs: 10,
              resultText: "gc-ready",
            },
          ],
        });

        const client = createStarClient({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const { client: rawDaemon } = await ensureDaemonClient({
          env: envCtx.env,
        });

        // Create and finish an active open session so an idle mcode worker sits in the pool.
        const inv = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "gc-threshold-check",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(inv.exitCode, 0, inv.stderr);
        const invData = parseJsonStdout<{ readonly sessionId: string }>(
          inv.stdout,
        ).data;

        // Create a second closed session whose worktree is temporarily dirty during close, then cleaned before gc.
        const invDirty = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "worktree",
            "-p",
            "gc-threshold-check",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invDirty.exitCode, 0, invDirty.stderr);
        const dirtySid = parseJsonStdout<{ readonly sessionId: string }>(
          invDirty.stdout,
        ).data.sessionId;
        const dirtyWt = (await client.getSessionStatus({ sessionId: dirtySid }))
          .session.workspace.worktreePath!;
        writeFileSync(path.join(dirtyWt, "temp-dirty.txt"), "dirty\n");
        const dirtyClose = await client.closeSession({ sessionId: dirtySid });
        assert.equal(dirtyClose.worktreeRetained, true);
        assert.equal(dirtyClose.worktreeRetainedReason, "dirty_workspace");
        rmSync(path.join(dirtyWt, "temp-dirty.txt"));

        // High idleMs (60_000) preserves the recently idle mcode worker while immediately reclaiming the closed clean worktree.
        const gcKeepWorker = await client.gc({ idleMs: 60_000 });
        assert.equal(gcKeepWorker.evictedWorkerCount, 0);
        assert.equal(gcKeepWorker.removedWorktreePaths.includes(dirtyWt), true);
        assert.equal(existsSync(dirtyWt), false);

        const diagRes = await rawDaemon.diagnostics.$get();
        assert.equal(diagRes.status, 200);
        const diag = await diagRes.json();
        assert.equal(
          diag.workerPool.managedProcesses.some((p) => p.harness === "mcode"),
          true,
        );

        // Zero idleMs evicts the idle worker immediately.
        await new Promise((r) => setTimeout(r, 15));
        const gcEvict = await client.gc({ idleMs: 0 });
        assert.equal(gcEvict.evictedWorkerCount >= 1, true);

        await client.closeSession({ sessionId: invData.sessionId });
      });
    },
  );
});
