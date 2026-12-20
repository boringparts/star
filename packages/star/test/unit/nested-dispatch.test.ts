import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { buildManagedHarnessEnv } from "../../src/adapters/env.ts";
import {
  computeCreateRequestFingerprint,
  computeInvokeRequestFingerprint,
} from "../../src/daemon/dispatch-receipts.ts";
import {
  buildManagedCallerHeaders,
  inspectManagedCallerEnv,
  MANAGED_CALLER_HEADER,
  MANAGED_TOKEN_HEADER,
  MANAGED_WORKER_TOKEN_HEADER,
  stripParentAgentPollution,
} from "../../src/shared/env.ts";
import { StarStorage } from "../../src/storage/sqlite.ts";

void describe("nested dispatch primitives", () => {
  void it("includes allowNestedDispatch in create and invoke idempotency fingerprints", () => {
    const base = {
      harness: "codex",
      model: "gpt-5",
      workspace: "inherit" as const,
      cwd: "/tmp/repo",
    };
    assert.equal(
      computeCreateRequestFingerprint(base),
      computeCreateRequestFingerprint({ ...base, allowNestedDispatch: false }),
    );
    assert.notEqual(
      computeCreateRequestFingerprint({ ...base, allowNestedDispatch: false }),
      computeCreateRequestFingerprint({ ...base, allowNestedDispatch: true }),
    );

    assert.equal(
      computeInvokeRequestFingerprint({ ...base, prompt: "hello" }),
      computeInvokeRequestFingerprint({
        ...base,
        prompt: "hello",
        allowNestedDispatch: false,
      }),
    );
    assert.notEqual(
      computeInvokeRequestFingerprint({
        ...base,
        prompt: "hello",
        allowNestedDispatch: false,
      }),
      computeInvokeRequestFingerprint({
        ...base,
        prompt: "hello",
        allowNestedDispatch: true,
      }),
    );
  });

  void it("persists and projects allowNestedDispatch and dispatchOrigin on sessions, turns, and turn lists", () => {
    const stateDir = mkdtempSync(path.join(tmpdir(), "star-nd-unit-"));
    const dbPath = path.join(stateDir, "star.sqlite");
    const storage = new StarStorage({
      dbPath,
      stateDir,
      nodeId: "node_test",
      daemonInstanceId: "dmn_1",
    });
    try {
      const parentAccepted = storage.acceptInvoke({
        sessionId: "ses_parent",
        requestHash: "h_parent",
        requestedTarget: { harness: "mcode", model: "acme/m" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: stateDir,
          effectiveCwd: stateDir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "parent task",
        allowNestedDispatch: true,
        archiveMode: "hub",
        archiveHubUrl: "https://hub.example.com",
      });
      assert.equal(parentAccepted.kind, "accepted");
      assert.equal(parentAccepted.session.allowNestedDispatch, true);
      assert.equal(parentAccepted.session.dispatchOrigin, undefined);
      assert.equal(
        storage.getRunningOrStoppingTurnIdForSession("ses_parent"),
        parentAccepted.turn.turnId,
      );

      const childCreate = storage.acceptCreate({
        sessionId: "ses_child_create",
        requestHash: "h_child_create",
        requestedTarget: { harness: "mcode", model: "acme/m" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: stateDir,
          effectiveCwd: stateDir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "local_only",
        dispatchOrigin: {
          sessionId: "ses_parent",
          turnId: parentAccepted.turn.turnId,
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
        },
      });
      assert.equal(childCreate.kind, "accepted");
      assert.equal(childCreate.session.allowNestedDispatch, false);
      assert.deepStrictEqual(childCreate.session.dispatchOrigin, {
        sessionId: "ses_parent",
        turnId: parentAccepted.turn.turnId,
      });

      const sendWithOrigin = storage.acceptSend({
        sessionId: "ses_child_create",
        requestHash: "h_send_origin",
        prompt: "child follow-up",
        dispatchOrigin: {
          sessionId: "ses_parent",
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
        },
      });
      assert.equal(sendWithOrigin.kind, "accepted");
      assert.deepStrictEqual(sendWithOrigin.turn.dispatchOrigin, {
        sessionId: "ses_parent",
      });
      assert.equal(
        storage.getSession("ses_child_create")?.allowNestedDispatch,
        false,
      );

      const listed = storage.listTurnsPage({ sessionId: "ses_child_create" });
      assert.equal(listed.ok, true);
      assert.deepStrictEqual(listed.items[0]?.dispatchOrigin, {
        sessionId: "ses_parent",
      });

      const childInvoke = storage.acceptInvoke({
        sessionId: "ses_child_invoke",
        requestHash: "h_child_invoke",
        requestedTarget: { harness: "mcode", model: "acme/m" },
        effortSelection: "harness_default",
        workspace: {
          mode: "inherit",
          requestedCwd: stateDir,
          effectiveCwd: stateDir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        prompt: "grandchild prompt",
        allowNestedDispatch: true,
        archiveMode: "local_only",
        dispatchOrigin: {
          sessionId: "ses_parent",
          turnId: parentAccepted.turn.turnId,
          archiveMode: "hub",
          archiveHubUrl: "https://hub.example.com",
        },
      });
      assert.equal(childInvoke.kind, "accepted");
      assert.equal(childInvoke.session.allowNestedDispatch, true);
      assert.deepStrictEqual(childInvoke.session.dispatchOrigin, {
        sessionId: "ses_parent",
        turnId: parentAccepted.turn.turnId,
      });
      assert.deepStrictEqual(childInvoke.turn.dispatchOrigin, {
        sessionId: "ses_parent",
        turnId: parentAccepted.turn.turnId,
      });

      // Unknown or terminal turns must not be returned as active origin turns.
      storage.markTurnDispatchUncertain({
        turnId: parentAccepted.turn.turnId,
        unknownReason: "daemon_restarted",
        unknownDetail: "simulated restart",
      });
      assert.equal(
        storage.getRunningOrStoppingTurnIdForSession("ses_parent"),
        undefined,
      );
    } finally {
      storage.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  void it("inspects managed caller env, builds IPC headers, and strips leaked STAR_MANAGED_* and STAR_HUB_* vars", () => {
    const unmanaged = inspectManagedCallerEnv({
      PATH: "/usr/bin",
      CODEX_THREAD_ID: "thread_outer_1",
    });
    assert.equal(unmanaged.isManaged, false);
    assert.equal(unmanaged.hasDaemonCredentials, false);

    const managedNoCreds = inspectManagedCallerEnv({
      STAR_MANAGED: "1",
    });
    assert.equal(managedNoCreds.isManaged, true);
    assert.equal(managedNoCreds.hasDaemonCredentials, false);

    const managedWorkerOnly = inspectManagedCallerEnv({
      STAR_MANAGED: "1",
      STAR_MANAGED_WORKER_TOKEN: "wtok_1",
    });
    assert.equal(managedWorkerOnly.isManaged, true);
    assert.equal(managedWorkerOnly.hasDaemonCredentials, false);
    assert.deepStrictEqual(buildManagedCallerHeaders(managedWorkerOnly), {
      [MANAGED_CALLER_HEADER]: "1",
      [MANAGED_WORKER_TOKEN_HEADER]: "wtok_1",
    });

    const managedNative = inspectManagedCallerEnv({
      STAR_MANAGED: "1",
      STAR_MANAGED_STATE_DIR: "/state",
      STAR_MANAGED_WORKER_ID: "wrk_1",
      STAR_MANAGED_WORKER_TOKEN: "wtok_1",
      MCODE_SESSION_ID: "native_abc",
    });
    assert.equal(managedNative.isManaged, true);
    assert.equal(managedNative.hasDaemonCredentials, false);
    assert.equal(managedNative.nestedDispatchHint, false);
    assert.deepStrictEqual(buildManagedCallerHeaders(managedNative), {
      [MANAGED_CALLER_HEADER]: "1",
      [MANAGED_WORKER_TOKEN_HEADER]: "wtok_1",
    });

    const managedCodexNative = inspectManagedCallerEnv({
      STAR_MANAGED: "1",
      STAR_MANAGED_WORKER_TOKEN: "wtok_1",
      CODEX_THREAD_ID: "thr_forged",
    });
    assert.equal(managedCodexNative.isManaged, true);
    assert.equal(managedCodexNative.hasDaemonCredentials, false);
    assert.deepStrictEqual(buildManagedCallerHeaders(managedCodexNative), {
      [MANAGED_CALLER_HEADER]: "1",
      [MANAGED_WORKER_TOKEN_HEADER]: "wtok_1",
    });

    const managedToken = inspectManagedCallerEnv({
      STAR_MANAGED: "1",
      STAR_MANAGED_CALLER_TOKEN: "ctok_1",
      STAR_MANAGED_SESSION_ID: "ses_1",
      STAR_MANAGED_NESTED_DISPATCH: "1",
    });
    assert.equal(managedToken.isManaged, true);
    assert.equal(managedToken.hasDaemonCredentials, true);
    assert.equal(managedToken.nestedDispatchHint, true);
    assert.deepStrictEqual(buildManagedCallerHeaders(managedToken), {
      [MANAGED_CALLER_HEADER]: "1",
      [MANAGED_TOKEN_HEADER]: "ctok_1",
    });

    const cleaned = stripParentAgentPollution({
      PATH: "/usr/bin",
      STAR_MANAGED: "1",
      STAR_MANAGED_CALLER_TOKEN: "leaked",
      STAR_MANAGED_WORKER_TOKEN: "leaked",
      STAR_MANAGED_STATE_DIR: "/old",
      STAR_MANAGED_WORKER_ID: "wrk_old",
      STAR_MANAGED_SESSION_ID: "ses_old",
      STAR_MANAGED_NESTED_DISPATCH: "1",
    });
    assert.deepStrictEqual(cleaned, { PATH: "/usr/bin" });

    const workerEnv = buildManagedHarnessEnv(
      {
        PATH: "/usr/bin",
        STAR_HUB_INGEST_URL: "https://hub.example.com",
        STAR_HUB_INGEST_TOKEN: "secret",
        STAR_MANAGED_CALLER_TOKEN: "stale",
        STAR_MANAGED_NESTED_DISPATCH: "1",
      },
      {
        STAR_MANAGED_WORKER_TOKEN: "fresh_wtok",
        STAR_MANAGED_WORKER_ID: "wrk_9",
      },
    );
    assert.equal(workerEnv.STAR_MANAGED, "1");
    assert.equal(workerEnv.STAR_HUB_INGEST_URL, undefined);
    assert.equal(workerEnv.STAR_HUB_INGEST_TOKEN, undefined);
    assert.equal(workerEnv.STAR_MANAGED_CALLER_TOKEN, undefined);
    assert.equal(workerEnv.STAR_MANAGED_NESTED_DISPATCH, undefined);
    assert.equal(workerEnv.STAR_MANAGED_WORKER_TOKEN, "fresh_wtok");
    assert.equal(workerEnv.STAR_MANAGED_WORKER_ID, "wrk_9");
  });
});
