import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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

import { createStarClient, isStarClientError } from "@boringparts/star";
import { createStarClient as createStarClientFromSubpath } from "@boringparts/star/client";
import { LOCAL_IPC_PROTOCOL_VERSION } from "@star/protocol";

import { resolveStarPaths } from "../../src/shared/paths.ts";
import {
  packageRoot,
  runSourceCliCommand,
  spawnCliProcess,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

async function waitForCondition<T>(
  check: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5000,
  stepMs = 20,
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

void describe("Fixed-target turn waiting, combined dispatch-wait, and exit vs interrupt isolation", () => {
  void it(
    "validates waitForTurns arguments, distinguishes empty sessions (409 NO_TURNS_IN_SESSION) from missing targets (404), pins session targets across multi-slice polls and follow-up turns, deduplicates mixed IDs, and handles terminal/unknown modes",
    { timeout: 60_000 },
    async (t) => {
      // 1. STAR_MANAGED blocks waitForTurns with zero side effects before touching stateDir/socket.
      const guardRoot = mkdtempSync(path.join(tmpdir(), "star-wait-guard-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "swg-"));
      t.after(() => {
        rmSync(guardRoot, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const untouchedStateDir = path.join(guardRoot, "state");
      const untouchedSocket = path.join(sockDir, "g.sock");

      const prevManaged = process.env.STAR_MANAGED;
      delete process.env.STAR_MANAGED;
      try {
        const guardedSdk = createStarClient({
          stateDir: untouchedStateDir,
          socketPath: untouchedSocket,
          cwd: guardRoot,
        });
        process.env.STAR_MANAGED = "1";
        await assert.rejects(
          () => guardedSdk.waitForTurns({ ids: ["ses_blocked"] }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "managed_forbidden" &&
            err.code === "MANAGED_RECURSION_FORBIDDEN",
        );
      } finally {
        if (prevManaged === undefined) {
          delete process.env.STAR_MANAGED;
        } else {
          process.env.STAR_MANAGED = prevManaged;
        }
      }
      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedSocket), false);

      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const t1Gate = path.join(envCtx.rootDir, "t1.gate");
        const t2Gate = path.join(envCtx.rootDir, "t2.gate");
        const pinA1MultiGate = path.join(envCtx.rootDir, "pin-a1-multi.gate");
        const pinA2MultiGate = path.join(envCtx.rootDir, "pin-a2-multi.gate");
        const pinB1MultiGate = path.join(envCtx.rootDir, "pin-b1-multi.gate");
        const pinA1SingleGate = path.join(envCtx.rootDir, "pin-a1-single.gate");
        const pinA2SingleGate = path.join(envCtx.rootDir, "pin-a2-single.gate");
        const pinB1SingleGate = path.join(envCtx.rootDir, "pin-b1-single.gate");
        const anySlowGate = path.join(envCtx.rootDir, "any-slow.gate");
        mkdirSync(path.dirname(t1Gate), { recursive: true });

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
              matchPrompt: "pin-turn-1",
              waitForFileBeforeTurnComplete: t1Gate,
              resultText: "PIN_T1_DONE",
            },
            {
              matchPrompt: "pin-turn-2",
              waitForFileBeforeTurnComplete: t2Gate,
              resultText: "PIN_T2_DONE",
            },
            {
              matchPrompt: "pin-a1-multi",
              waitForFileBeforeTurnComplete: pinA1MultiGate,
              resultText: "PIN_A1_MULTI_DONE",
            },
            {
              matchPrompt: "pin-a2-multi",
              waitForFileBeforeTurnComplete: pinA2MultiGate,
              resultText: "PIN_A2_MULTI_DONE",
            },
            {
              matchPrompt: "pin-b1-multi",
              waitForFileBeforeTurnComplete: pinB1MultiGate,
              resultText: "PIN_B1_MULTI_DONE",
            },
            {
              matchPrompt: "pin-a1-single",
              waitForFileBeforeTurnComplete: pinA1SingleGate,
              resultText: "PIN_A1_SINGLE_DONE",
            },
            {
              matchPrompt: "pin-a2-single",
              waitForFileBeforeTurnComplete: pinA2SingleGate,
              resultText: "PIN_A2_SINGLE_DONE",
            },
            {
              matchPrompt: "pin-b1-single",
              waitForFileBeforeTurnComplete: pinB1SingleGate,
              resultText: "PIN_B1_SINGLE_DONE",
            },
            {
              matchPrompt: "any-slow",
              waitForFileBeforeTurnComplete: anySlowGate,
              resultText: "ANY_SLOW_DONE",
            },
            {
              matchPrompt: "turn-fail",
              failTurn: {
                message: "simulated turn failure",
              },
            },
            {
              matchPrompt: "orphan-survivor",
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

        // 2. Client-side argument validation before RPC.
        await assert.rejects(
          () => sdk.waitForTurns({ ids: [] }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "invalid_argument",
        );
        await assert.rejects(
          () =>
            sdk.waitForTurns({
              ids: ["ses_ok"],
              mode: "invalid" as "all",
            }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "invalid_argument",
        );
        await assert.rejects(
          () => sdk.waitForTurns({ ids: ["ses_ok"], timeoutMs: 0 }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "invalid_argument",
        );
        await assert.rejects(
          () => sdk.waitForTurns({ ids: ["ses_ok"], timeoutMs: -5 }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "invalid_argument",
        );
        await assert.rejects(
          () => sdk.waitForTurns({ ids: [".."] }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "invalid_argument",
        );

        // 3. Distinguish missing session (404 not_found) vs created session with zero turns (409 NO_TURNS_IN_SESSION).
        await assert.rejects(
          () => sdk.waitForTurns({ ids: ["ses_nonexistent"] }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "not_found" &&
            err.code === "SESSION_NOT_FOUND",
        );
        await assert.rejects(
          () => sdk.waitForTurns({ ids: ["trn_nonexistent"] }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "not_found" &&
            err.code === "TURN_NOT_FOUND",
        );

        const emptyCreated = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
        });
        await assert.rejects(
          () => sdk.waitForTurns({ ids: [emptyCreated.session.sessionId] }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "state_conflict" &&
            err.code === "NO_TURNS_IN_SESSION",
        );

        const emptyWaitCli = await runSourceCliCommand({
          args: ["wait", emptyCreated.session.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyWaitCli.exitCode, 1);
        assert.equal(
          (
            JSON.parse(emptyWaitCli.stderr) as {
              readonly data: { readonly code: string };
            }
          ).data.code,
          "NO_TURNS_IN_SESSION",
        );

        const emptyWaitTextCli = await runSourceCliCommand({
          args: ["wait", emptyCreated.session.sessionId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(emptyWaitTextCli.exitCode, 1);
        assert.match(emptyWaitTextCli.stderr, /NO_TURNS_IN_SESSION/);

        await sdk.closeSession({ sessionId: emptyCreated.session.sessionId });

        // 4. Pin session ID at acceptance across multi-slice polling AND immediate T2 follow-up dispatch; deduplicate [sessionId, latestTurnId].
        const pinSession = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
        });
        const sid = pinSession.session.sessionId;
        const sentT1 = await sdk.sendTurn({
          sessionId: sid,
          prompt: "pin-turn-1",
        });
        const t1Id = sentT1.turn.turnId;

        const daemonClient = await envCtx.getDaemonClient();
        const waitPromise = sdk.waitForTurns({
          ids: [sid, t1Id, sid],
          pollSliceMs: 40,
        });

        await waitForCondition(async () => {
          const res = await daemonClient.v1.turns.waiters.$get();
          if (res.status !== 200) return undefined;
          const payload = await res.json();
          return payload.turnIds.includes(t1Id) ? true : undefined;
        });

        // Let at least two poll slices pass before releasing T1, then immediately send T2 when T1 completes!
        await new Promise((r) => setTimeout(r, 110));
        writeFileSync(t1Gate, "go\n", "utf8");
        const t1Settled = await waitForCondition(async () => {
          const st = await sdk.getTurnStatus({ turnId: t1Id });
          return st.turn.status === "completed" ? st.turn : undefined;
        });
        assert.equal(t1Settled.status, "completed");

        const sentT2 = await sdk.sendTurn({
          sessionId: sid,
          prompt: "pin-turn-2",
        });
        const t2Id = sentT2.turn.turnId;
        assert.notEqual(t2Id, t1Id);

        const waitedPinned = await waitPromise;
        assert.equal(waitedPinned.satisfied, true);
        assert.equal(waitedPinned.blockedByUnknown, false);
        assert.equal(waitedPinned.timedOut, false);
        assert.equal(
          waitedPinned.turns.length,
          1,
          "Duplicate [sessionId, latestTurnId, sessionId] must deduplicate to 1 turn",
        );
        assert.equal(waitedPinned.turns[0]?.turnId, t1Id);
        assert.equal(waitedPinned.turns[0]?.status, "completed");
        assert.equal(waitedPinned.turns[0]?.resultText, "PIN_T1_DONE");

        // T2 must still be running, unaffected by T1's wait!
        const t2Status = await sdk.getTurnStatus({ turnId: t2Id });
        assert.equal(t2Status.turn.status, "running");

        // 5. Cancelling SDK waitForTurns via AbortSignal throws aborted WITHOUT interrupting T2!
        const waitAbortCtrl = new AbortController();
        const waitT2Aborted = assert.rejects(
          () =>
            sdk.waitForTurns({ ids: [t2Id] }, { signal: waitAbortCtrl.signal }),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "aborted" &&
            err.code === "OPERATION_ABORTED",
        );
        await waitForCondition(async () => {
          const res = await daemonClient.v1.turns.waiters.$get();
          if (res.status !== 200) return undefined;
          const payload = await res.json();
          return payload.turnIds.includes(t2Id) ? true : undefined;
        });
        waitAbortCtrl.abort("caller-cancel");
        await waitT2Aborted;
        writeFileSync(t2Gate, "go\n", "utf8");
        const waitedT2 = await sdk.waitForTurns({ ids: [t2Id] });
        assert.equal(waitedT2.satisfied, true);
        assert.equal(waitedT2.turns[0]?.status, "completed");
        assert.equal(waitedT2.turns[0]?.resultText, "PIN_T2_DONE");
        await sdk.closeSession({ sessionId: sid });

        // 4b. Dual-session mode: "all" pinning across BOTH multi-slice (pollSliceMs: 40) AND single long slice:
        //     releasing T_A1 + immediately dispatching running T_A2 while T_B1 is still running MUST settle on [T_A1, T_B1]
        //     as soon as T_B1 finishes, NEVER drifting to running T_A2!
        for (const variant of [
          {
            label: "multi-slice",
            pollSliceMs: 40,
            sliceDwellMs: 95,
            a1Prompt: "pin-a1-multi",
            a2Prompt: "pin-a2-multi",
            b1Prompt: "pin-b1-multi",
            a1Gate: pinA1MultiGate,
            a2Gate: pinA2MultiGate,
            b1Gate: pinB1MultiGate,
            a1Text: "PIN_A1_MULTI_DONE",
            a2Text: "PIN_A2_MULTI_DONE",
            b1Text: "PIN_B1_MULTI_DONE",
          },
          {
            label: "single-long-slice",
            pollSliceMs: 15_000,
            sliceDwellMs: 40,
            a1Prompt: "pin-a1-single",
            a2Prompt: "pin-a2-single",
            b1Prompt: "pin-b1-single",
            a1Gate: pinA1SingleGate,
            a2Gate: pinA2SingleGate,
            b1Gate: pinB1SingleGate,
            a1Text: "PIN_A1_SINGLE_DONE",
            a2Text: "PIN_A2_SINGLE_DONE",
            b1Text: "PIN_B1_SINGLE_DONE",
          },
        ] as const) {
          const sesA = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          const sesB = await sdk.createSession({
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
          });
          const sentA1 = await sdk.sendTurn({
            sessionId: sesA.session.sessionId,
            prompt: variant.a1Prompt,
          });
          const sentB1 = await sdk.sendTurn({
            sessionId: sesB.session.sessionId,
            prompt: variant.b1Prompt,
          });
          const tA1Id = sentA1.turn.turnId;
          const tB1Id = sentB1.turn.turnId;

          const dualWaitPromise = sdk.waitForTurns({
            ids: [sesA.session.sessionId, sesB.session.sessionId],
            mode: "all",
            pollSliceMs: variant.pollSliceMs,
            timeoutMs: 15_000,
          });

          await waitForCondition(async () => {
            const res = await daemonClient.v1.turns.waiters.$get();
            if (res.status !== 200) return undefined;
            const payload = await res.json();
            return payload.turnIds.includes(tA1Id) &&
              payload.turnIds.includes(tB1Id)
              ? true
              : undefined;
          });

          // Cross first slice boundary while both T_A1 and T_B1 are running.
          await new Promise((r) => setTimeout(r, variant.sliceDwellMs));
          assert.equal(
            (await sdk.getTurnStatus({ turnId: tB1Id })).turn.status,
            "running",
          );

          // Complete T_A1 while T_B1 stays running, then immediately start running T_A2 on ses_A.
          writeFileSync(variant.a1Gate, "go\n", "utf8");
          await waitForCondition(async () => {
            const st = await sdk.getTurnStatus({ turnId: tA1Id });
            return st.turn.status === "completed" ? true : undefined;
          });
          const sentA2 = await sdk.sendTurn({
            sessionId: sesA.session.sessionId,
            prompt: variant.a2Prompt,
          });
          const tA2Id = sentA2.turn.turnId;
          assert.notEqual(tA2Id, tA1Id);
          assert.equal(
            (await sdk.getTurnStatus({ turnId: tA2Id })).turn.status,
            "running",
          );
          assert.equal(
            (await sdk.getTurnStatus({ turnId: tB1Id })).turn.status,
            "running",
          );

          // Cross next slice boundary while T_A2 and T_B1 are both running, then release T_B1.
          await new Promise((r) => setTimeout(r, variant.sliceDwellMs));
          await waitForCondition(async () => {
            const res = await daemonClient.v1.turns.waiters.$get();
            if (res.status !== 200) return undefined;
            const payload = await res.json();
            assert.equal(
              payload.turnIds.includes(tA2Id),
              false,
              `${variant.label}: active waiter must never drift to T_A2`,
            );
            return payload.turnIds.includes(tB1Id) ? true : undefined;
          });
          assert.equal(
            (await sdk.getTurnStatus({ turnId: tA2Id })).turn.status,
            "running",
          );
          writeFileSync(variant.b1Gate, "go\n", "utf8");

          const dualWaited = await dualWaitPromise;
          assert.equal(
            dualWaited.satisfied,
            true,
            `${variant.label}: waitForTurns must satisfy immediately when T_B1 finishes`,
          );
          assert.equal(dualWaited.blockedByUnknown, false);
          assert.equal(dualWaited.timedOut, false);
          assert.deepStrictEqual(
            dualWaited.turns.map((turn) => turn.turnId),
            [tA1Id, tB1Id],
          );
          assert.equal(dualWaited.turns[0]?.status, "completed");
          assert.equal(dualWaited.turns[0]?.resultText, variant.a1Text);
          assert.equal(dualWaited.turns[1]?.status, "completed");
          assert.equal(dualWaited.turns[1]?.resultText, variant.b1Text);

          // T_A2 must still be running, proving waitForTurns pinned [T_A1, T_B1] without drifting to T_A2!
          assert.equal(
            (await sdk.getTurnStatus({ turnId: tA2Id })).turn.status,
            "running",
          );
          writeFileSync(variant.a2Gate, "go\n", "utf8");
          const waitedA2 = await sdk.waitForTurns({ ids: [tA2Id] });
          assert.equal(waitedA2.turns[0]?.status, "completed");
          assert.equal(waitedA2.turns[0]?.resultText, variant.a2Text);

          await sdk.closeSession({ sessionId: sesA.session.sessionId });
          await sdk.closeSession({ sessionId: sesB.session.sessionId });
        }

        // 6. Failed turn resolves satisfied: true with failed outcome preserved.
        const failedInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "turn-fail",
        });
        const waitedFailed = await sdk.waitForTurns({
          ids: [failedInv.turn.turnId],
        });
        assert.equal(waitedFailed.satisfied, true);
        assert.equal(waitedFailed.blockedByUnknown, false);
        assert.equal(waitedFailed.timedOut, false);
        assert.equal(waitedFailed.turns[0]?.status, "failed");
        assert.ok(waitedFailed.turns[0]?.error?.code !== undefined);
        await sdk.closeSession({ sessionId: failedInv.session.sessionId });

        // 7. Unknown turn + running turn: `all` returns immediately (blockedByUnknown: true), while `any` waits for running turn!
        const orphanInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "orphan-survivor",
        });
        const orphanPid = await waitForCondition(async () => {
          const diag = await envCtx.readDiagnostics();
          return diag?.workerPool.managedProcesses[0]?.pid;
        });
        await envCtx.killDaemonForcefully();

        const sdkAfterCrash = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const slowInv = await sdkAfterCrash.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "any-slow",
        });

        const allStart = Date.now();
        const waitAllBlocked = await sdkAfterCrash.waitForTurns({
          ids: [orphanInv.turn.turnId, slowInv.turn.turnId],
          mode: "all",
          timeoutMs: 5000,
        });
        assert.ok(
          Date.now() - allStart < 2000,
          "mode: 'all' with an unknown turn must return immediately without waiting for timeoutMs",
        );
        assert.equal(waitAllBlocked.satisfied, false);
        assert.equal(waitAllBlocked.blockedByUnknown, true);
        assert.equal(waitAllBlocked.timedOut, false);
        assert.deepStrictEqual(waitAllBlocked.unknownTurnIds, [
          orphanInv.turn.turnId,
        ]);
        assert.deepStrictEqual(waitAllBlocked.pendingTurnIds, [
          slowInv.turn.turnId,
        ]);
        assert.equal(waitAllBlocked.turns.length, 2);

        const anyUnknownOnlyStart = Date.now();
        const waitAnyOnlyUnknown = await sdkAfterCrash.waitForTurns({
          ids: [orphanInv.turn.turnId],
          mode: "any",
          timeoutMs: 5000,
        });
        assert.ok(Date.now() - anyUnknownOnlyStart < 2000);
        assert.equal(waitAnyOnlyUnknown.satisfied, false);
        assert.equal(waitAnyOnlyUnknown.blockedByUnknown, true);
        assert.equal(waitAnyOnlyUnknown.timedOut, false);
        assert.deepStrictEqual(waitAnyOnlyUnknown.unknownTurnIds, [
          orphanInv.turn.turnId,
        ]);

        const cliWaitUnknownText = await runSourceCliCommand({
          args: ["wait", orphanInv.turn.turnId, "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          waitTimeoutMs: 5000,
        });
        assert.equal(cliWaitUnknownText.exitCode, 1);
        assert.match(cliWaitUnknownText.stderr, /satisfied=false/);
        assert.match(cliWaitUnknownText.stderr, /blockedByUnknown=true/);
        assert.match(cliWaitUnknownText.stderr, /timedOut=false/);
        assert.match(cliWaitUnknownText.stderr, /UnverifiedTargets:/);

        // mode: "any" with [unknown, running] waits for the running turn and returns timedOut: true if timeoutMs elapses first,
        // then returns satisfied: true as soon as the running turn finishes!
        const waitAnyTimeout = await sdkAfterCrash.waitForTurns({
          ids: [orphanInv.turn.turnId, slowInv.turn.turnId],
          mode: "any",
          timeoutMs: 120,
        });
        assert.equal(waitAnyTimeout.satisfied, false);
        assert.equal(waitAnyTimeout.blockedByUnknown, false);
        assert.equal(waitAnyTimeout.timedOut, true);
        assert.deepStrictEqual(waitAnyTimeout.unknownTurnIds, [
          orphanInv.turn.turnId,
        ]);
        assert.deepStrictEqual(waitAnyTimeout.pendingTurnIds, [
          slowInv.turn.turnId,
        ]);

        const waitAnyPromise = sdkAfterCrash.waitForTurns({
          ids: [orphanInv.turn.turnId, slowInv.turn.turnId],
          mode: "any",
          timeoutMs: 5000,
        });
        await new Promise((r) => setTimeout(r, 40));
        writeFileSync(anySlowGate, "go\n", "utf8");
        const waitAnySatisfied = await waitAnyPromise;
        assert.equal(waitAnySatisfied.satisfied, true);
        assert.equal(waitAnySatisfied.blockedByUnknown, false);
        assert.equal(waitAnySatisfied.timedOut, false);
        assert.equal(
          waitAnySatisfied.turns.find((t2) => t2.turnId === slowInv.turn.turnId)
            ?.status,
          "completed",
        );
        await sdkAfterCrash.closeSession({
          sessionId: slowInv.session.sessionId,
        });

        // Terminate orphan worker -> waitForTurns auto-reverifies unknown -> lost -> satisfied: true!
        try {
          process.kill(-orphanPid, "SIGKILL");
        } catch {
          process.kill(orphanPid, "SIGKILL");
        }
        await waitForCondition(() => {
          try {
            process.kill(orphanPid, 0);
            return undefined;
          } catch {
            return true;
          }
        });
        const waitOrphanLost = await sdkAfterCrash.waitForTurns({
          ids: [orphanInv.turn.turnId],
          timeoutMs: 5000,
        });
        assert.equal(waitOrphanLost.satisfied, true);
        assert.equal(waitOrphanLost.blockedByUnknown, false);
        assert.equal(waitOrphanLost.timedOut, false);
        assert.deepStrictEqual(waitOrphanLost.unknownTurnIds, []);
        assert.equal(waitOrphanLost.turns[0]?.status, "lost");

        // CLI `star wait <orphanTurnId>` also exits 0 for `lost` (completing all 4 terminal status assertions).
        const waitLostCli = await runSourceCliCommand({
          args: ["wait", orphanInv.turn.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitLostCli.exitCode, 0, waitLostCli.stderr);
        const waitLostCliData = (
          JSON.parse(waitLostCli.stdout) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly turns: readonly { readonly status: string }[];
            };
          }
        ).data;
        assert.equal(waitLostCliData.satisfied, true);
        assert.equal(waitLostCliData.turns[0]?.status, "lost");

        await sdkAfterCrash.closeSession({
          sessionId: orphanInv.session.sessionId,
        });
      });
    },
  );

  void it(
    "exposes sendTurnAndWait and invokeAndWait with STAR_MANAGED protection, failed-turn preservation, and reused/interruptOnAbort signal ownership",
    { timeout: 60_000 },
    async (t) => {
      // 1. STAR_MANAGED blocks sendTurnAndWait and invokeAndWait with zero side effects.
      const guardRoot = mkdtempSync(path.join(tmpdir(), "star-comb-guard-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "scg-"));
      t.after(() => {
        rmSync(guardRoot, { recursive: true, force: true });
        rmSync(sockDir, { recursive: true, force: true });
      });

      const untouchedStateDir = path.join(guardRoot, "state");
      const untouchedSocket = path.join(sockDir, "g.sock");

      const prevManaged = process.env.STAR_MANAGED;
      delete process.env.STAR_MANAGED;
      try {
        const guardedSdk = createStarClient({
          stateDir: untouchedStateDir,
          socketPath: untouchedSocket,
          cwd: guardRoot,
        });
        process.env.STAR_MANAGED = "1";
        for (const call of [
          () =>
            guardedSdk.sendTurnAndWait({
              sessionId: "ses_blocked",
              prompt: "blocked",
            }),
          () =>
            guardedSdk.invokeAndWait({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              prompt: "blocked",
            }),
        ]) {
          await assert.rejects(
            call,
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "managed_forbidden" &&
              err.code === "MANAGED_RECURSION_FORBIDDEN",
          );
        }
      } finally {
        if (prevManaged === undefined) {
          delete process.env.STAR_MANAGED;
        } else {
          process.env.STAR_MANAGED = prevManaged;
        }
      }
      assert.equal(existsSync(untouchedStateDir), false);
      assert.equal(existsSync(untouchedSocket), false);

      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdkGate = path.join(envCtx.rootDir, "comb-sdk.gate");
        const sdkSendGate = path.join(envCtx.rootDir, "comb-sdk-send.gate");
        const reuseGate = path.join(envCtx.rootDir, "comb-reuse.gate");
        const parallelGate = path.join(envCtx.rootDir, "comb-parallel.gate");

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
              matchPrompt: "comb-fast",
              writeFile: {
                relativePath: "output.txt",
                content: "dirty-from-turn\n",
              },
              resultText: "COMB_FAST_DONE",
            },
            {
              matchPrompt: "comb-fail",
              failTurn: {
                message: "comb failed cleanly",
              },
            },
            {
              matchPrompt: "comb-sdk-abort",
              waitForFileBeforeTurnComplete: sdkGate,
              resultText: "COMB_SDK_ABORT_SURVIVED",
            },
            {
              matchPrompt: "comb-send-abort",
              waitForFileBeforeTurnComplete: sdkSendGate,
              resultText: "COMB_SEND_ABORT_SURVIVED",
            },
            {
              matchPrompt: "comb-reused-abort",
              waitForFileBeforeTurnComplete: reuseGate,
              resultText: "COMB_REUSED_SURVIVED",
            },
            {
              matchPrompt: "comb-parallel",
              waitForFileBeforeTurnComplete: parallelGate,
              resultText: "COMB_PARALLEL_SURVIVED",
            },
            {
              matchPrompt: "comb-hang-int",
              hangUntilInterrupt: true,
              interruptDelayMs: 40,
            },
            {
              matchPrompt: "comb-slow-int",
              hangUntilInterrupt: true,
              interruptDelayMs: 300,
            },
          ],
        });

        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const daemonClient = await envCtx.getDaemonClient();

        const waitForActiveWaiter = async (
          knownTurnIds: ReadonlySet<string> = new Set(),
        ): Promise<string> => {
          return await waitForCondition(async () => {
            const res = await daemonClient.v1.turns.waiters.$get();
            if (res.status !== 200) return undefined;
            const payload = await res.json();
            return payload.turnIds.find((id) => !knownTurnIds.has(id));
          });
        };

        // 2. Argument validation BEFORE dispatching a turn.
        await assert.rejects(
          () =>
            sdk.invokeAndWait({
              harness: "mcode",
              model: "acme/shared-model",
              workspace: "inherit",
              prompt: "comb-fast",
              timeoutMs: 0,
            }),
          (err: unknown) =>
            isStarClientError(err) && err.category === "invalid_argument",
        );
        assert.deepStrictEqual((await sdk.listSessions()).items, []);

        // 3. invokeAndWait & sendTurnAndWait normal completion refresh session state and return `{ session, turn, reused, wait }`.
        const invOk = await sdk.invokeAndWait({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "worktree",
          prompt: "comb-fast",
          requestId: "req-comb-inv-1",
        });
        assert.equal(invOk.reused, false);
        assert.equal(invOk.turn.status, "completed");
        assert.equal(invOk.turn.resultText, "COMB_FAST_DONE");
        assert.equal(invOk.wait.satisfied, true);
        assert.equal(invOk.session.summaryStatus, "idle");
        assert.equal("dirty" in invOk.session.workspace, false);
        assert.equal("headCommit" in invOk.session.workspace, false);
        assert.ok(invOk.session.workspace.baseCommit !== undefined);
        assert.equal(
          execFileSync("git", ["status", "--porcelain"], {
            cwd: invOk.session.workspace.effectiveCwd,
            encoding: "utf8",
          }).trim(),
          "?? output.txt",
        );

        // Failed turn resolves in SDK `sendTurnAndWait` with `wait.satisfied: true` & `turn.status: "failed"`,
        // while foreground CLI `star send` exits 1 with `turnFailed`.
        const sendFail = await sdk.sendTurnAndWait({
          sessionId: invOk.session.sessionId,
          prompt: "comb-fail",
        });
        assert.equal(sendFail.reused, false);
        assert.equal(sendFail.wait.satisfied, true);
        assert.equal(sendFail.turn.status, "failed");
        assert.equal(sendFail.session.summaryStatus, "failed");

        const cliSendFail = await runSourceCliCommand({
          args: ["send", invOk.session.sessionId, "-p", "comb-fail"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliSendFail.exitCode, 1);
        assert.equal(
          (
            JSON.parse(cliSendFail.stderr) as {
              readonly variant: string;
            }
          ).variant,
          "turnFailed",
        );

        await sdk.closeSession({ sessionId: invOk.session.sessionId });

        // 4. Default SDK `invokeAndWait` & `sendTurnAndWait` AbortSignal cancels local wait ONLY without interrupting turn.
        const invAbortCtrl = new AbortController();
        const invAbortRejected = assert.rejects(
          () =>
            sdk.invokeAndWait(
              {
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                prompt: "comb-sdk-abort",
              },
              { signal: invAbortCtrl.signal },
            ),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "aborted" &&
            err.code === "OPERATION_ABORTED",
        );
        await waitForActiveWaiter();
        invAbortCtrl.abort("sdk-cancel-1");
        await invAbortRejected;
        writeFileSync(sdkGate, "go\n", "utf8");
        const survivedSessions = await sdk.listSessions();
        const invAbortSid = survivedSessions.items[0]?.sessionId;
        assert.ok(invAbortSid !== undefined);
        const waitedInvAbort = await sdk.waitForTurns({ ids: [invAbortSid] });
        assert.equal(waitedInvAbort.turns[0]?.status, "completed");
        assert.equal(
          waitedInvAbort.turns[0]?.resultText,
          "COMB_SDK_ABORT_SURVIVED",
        );
        await sdk.closeSession({ sessionId: invAbortSid });

        // 5. `interruptOnAbort: true` with `reused === false` interrupts exact target turn (isolated from parallel session),
        // and `settleSignal` exits post-interrupt wait cleanly in `stopping`.
        const parallelSession = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "comb-parallel",
        });

        const firstAbort = new AbortController();
        const intPromise = sdk.invokeAndWait(
          {
            harness: "mcode",
            model: "acme/shared-model",
            workspace: "inherit",
            prompt: "comb-hang-int",
            interruptOnAbort: true,
          },
          { signal: firstAbort.signal },
        );
        await waitForActiveWaiter(new Set([parallelSession.turn.turnId]));
        firstAbort.abort("SIGINT");
        const intRes = await intPromise;
        assert.equal(intRes.reused, false);
        assert.equal(intRes.turn.status, "interrupted");
        assert.equal(intRes.wait.satisfied, true);
        assert.equal(
          (await sdk.getTurnStatus({ turnId: parallelSession.turn.turnId }))
            .turn.status,
          "running",
        );
        writeFileSync(parallelGate, "go\n", "utf8");
        const parallelWait = await sdk.waitForTurns({
          ids: [parallelSession.turn.turnId],
        });
        assert.equal(parallelWait.turns[0]?.status, "completed");
        await sdk.closeSession({
          sessionId: parallelSession.session.sessionId,
        });

        // Two-stage settleSignal on sendTurnAndWait with `interruptOnAbort: true`
        const sig1 = new AbortController();
        const sig2 = new AbortController();
        const twoStagePromise = sdk.sendTurnAndWait(
          {
            sessionId: intRes.session.sessionId,
            prompt: "comb-slow-int",
            interruptOnAbort: true,
            pollSliceMs: 40,
          },
          { signal: sig1.signal, settleSignal: sig2.signal },
        );
        const slowTurnId = await waitForActiveWaiter();
        sig1.abort("SIGINT");
        await waitForCondition(async () => {
          const st = await sdk.getTurnStatus({ turnId: slowTurnId });
          return st.turn.status === "stopping" ? true : undefined;
        });
        sig2.abort("SIGINT");
        const twoStage = await twoStagePromise;
        assert.equal(twoStage.turn.status, "stopping");
        const finalSlowInt = await sdk.waitForTurns({
          ids: [twoStage.turn.turnId],
        });
        assert.equal(finalSlowInt.turns[0]?.status, "interrupted");
        await sdk.closeSession({ sessionId: intRes.session.sessionId });

        // 6. `interruptOnAbort: true` with `reused === true` does NOT interrupt and throws `aborted`, while original turn completes!
        const origInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "comb-reused-abort",
          requestId: "req-comb-reused",
        });
        assert.equal(origInv.reused, false);

        const retryAbort = new AbortController();
        const retryRejected = assert.rejects(
          () =>
            sdk.invokeAndWait(
              {
                harness: "mcode",
                model: "acme/shared-model",
                workspace: "inherit",
                prompt: "comb-reused-abort",
                requestId: "req-comb-reused",
                interruptOnAbort: true,
              },
              { signal: retryAbort.signal },
            ),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "aborted" &&
            err.code === "OPERATION_ABORTED",
        );
        await waitForActiveWaiter();
        retryAbort.abort("SIGINT");
        await retryRejected;

        writeFileSync(reuseGate, "go\n", "utf8");
        const origSettled = await sdk.waitForTurns({
          ids: [origInv.turn.turnId],
        });
        assert.equal(origSettled.turns[0]?.status, "completed");
        assert.equal(origSettled.turns[0]?.resultText, "COMB_REUSED_SURVIVED");
        await sdk.closeSession({ sessionId: origInv.session.sessionId });

        // 7. sendTurnAndWait default AbortSignal cancels wait ONLY without interrupting the turn.
        const sendAbortSession = await sdk.createSession({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
        });
        const sendAbortCtrl = new AbortController();
        const sendAbortRejected = assert.rejects(
          () =>
            sdk.sendTurnAndWait(
              {
                sessionId: sendAbortSession.session.sessionId,
                prompt: "comb-send-abort",
              },
              { signal: sendAbortCtrl.signal },
            ),
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "aborted" &&
            err.code === "OPERATION_ABORTED",
        );
        await waitForActiveWaiter();
        sendAbortCtrl.abort("sdk-send-cancel");
        await sendAbortRejected;
        writeFileSync(sdkSendGate, "go\n", "utf8");
        const waitedSendAbort = await sdk.waitForTurns({
          ids: [sendAbortSession.session.sessionId],
        });
        assert.equal(waitedSendAbort.turns[0]?.status, "completed");
        assert.equal(
          waitedSendAbort.turns[0]?.resultText,
          "COMB_SEND_ABORT_SURVIVED",
        );
        await sdk.closeSession({
          sessionId: sendAbortSession.session.sessionId,
        });
      });
    },
  );

  void it(
    "isolates real CLI SIGINT ownership (retryer reused=true vs initiator reused=false), broken stdout pipes (EPIPE), and multi-waiter + log-subscriber disconnects",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const retryGate = path.join(envCtx.rootDir, "cli-retry.gate");
        const sendRetryGate = path.join(envCtx.rootDir, "cli-send-retry.gate");
        const parallelGate = path.join(envCtx.rootDir, "cli-parallel.gate");
        const pipeWaitGate = path.join(envCtx.rootDir, "cli-pipe-wait.gate");
        const pipeInvokeGate = path.join(envCtx.rootDir, "cli-pipe-inv.gate");
        const pipeLogsGate = path.join(envCtx.rootDir, "cli-pipe-logs.gate");
        const multiGate = path.join(envCtx.rootDir, "cli-multi.gate");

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
              matchPrompt: "cli-retry-target",
              waitForFileBeforeTurnComplete: retryGate,
              resultText: "CLI_RETRY_COMPLETED",
            },
            {
              matchPrompt: "cli-send-retry-target",
              waitForFileBeforeTurnComplete: sendRetryGate,
              resultText: "CLI_SEND_RETRY_COMPLETED",
            },
            {
              matchPrompt: "cli-parallel-target",
              waitForFileBeforeTurnComplete: parallelGate,
              resultText: "CLI_PARALLEL_COMPLETED",
            },
            {
              matchPrompt: "cli-initiator-hang",
              hangUntilInterrupt: true,
              interruptDelayMs: 40,
            },
            {
              matchPrompt: "cli-pipe-wait",
              waitForFileBeforeTurnComplete: pipeWaitGate,
              resultText: "CLI_PIPE_WAIT_COMPLETED",
            },
            {
              matchPrompt: "cli-pipe-invoke",
              waitForFileBeforeTurnComplete: pipeInvokeGate,
              resultText: "CLI_PIPE_INVOKE_COMPLETED",
            },
            {
              matchPrompt: "cli-pipe-logs",
              updates: [
                {
                  sessionUpdate: "agent_thought_chunk",
                  content: { type: "text", text: "first milestone" },
                },
              ],
              waitForFileBeforeTurnComplete: pipeLogsGate,
              resultText: "CLI_PIPE_LOGS_COMPLETED",
            },
            {
              matchPrompt: "cli-multi-target",
              waitForFileBeforeTurnComplete: multiGate,
              resultText: "CLI_MULTI_COMPLETED",
            },
            {
              matchPrompt: "cli-fail-target",
              failTurn: {
                message: "cli failed turn",
              },
            },
          ],
        });

        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const daemonClient = await envCtx.getDaemonClient();

        const spawnSourceCli = (args: readonly string[]) => {
          const child = spawn(
            process.execPath,
            [
              "--disable-warning=ExperimentalWarning",
              "--conditions=source",
              path.join(packageRoot, "src", "cli.ts"),
              ...args,
            ],
            {
              cwd: envCtx.repoDir,
              env: envCtx.env,
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let stdout = "";
          let stderr = "";
          child.stdout.setEncoding("utf8");
          child.stderr.setEncoding("utf8");
          child.stdout.on("data", (chunk: string) => {
            stdout += chunk;
          });
          child.stderr.on("data", (chunk: string) => {
            stderr += chunk;
          });
          const closed = new Promise<{
            readonly exitCode: number;
            readonly stdout: string;
            readonly stderr: string;
          }>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", (code) => {
              resolve({ exitCode: code ?? 1, stdout, stderr });
            });
          });
          return { child, closed };
        };

        const waitForWaiter = async (turnId: string): Promise<void> => {
          await waitForCondition(async () => {
            const res = await daemonClient.v1.turns.waiters.$get();
            if (res.status !== 200) return undefined;
            const body = await res.json();
            return body.turnIds.includes(turnId) ? true : undefined;
          });
        };

        // 1. CLI `wait --all --any` rejects with usage exit code 2 before execution.
        const conflictingWait = await runSourceCliCommand({
          args: ["wait", "--all", "--any", "ses_dummy"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(conflictingWait.exitCode, 2);

        // 2. A dispatches with `--detach`, B retries foreground with same `--request-id`, receives real OS SIGINT ->
        //    B exits 1 without interrupting A, and A completes normally!
        const detA = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "cli-retry-target",
            "--request-id",
            "req-os-retry-invoke",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(detA.exitCode, 0, detA.stderr);
        const detAData = (
          JSON.parse(detA.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly reused: boolean;
            };
          }
        ).data;
        assert.equal(detAData.reused, false);

        const procB = spawnSourceCli([
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "-p",
          "cli-retry-target",
          "--request-id",
          "req-os-retry-invoke",
        ]);
        await waitForWaiter(detAData.turnId);
        procB.child.kill("SIGINT");
        const resB = await procB.closed;
        assert.equal(resB.exitCode, 1);
        assert.equal(
          (
            JSON.parse(resB.stderr) as {
              readonly data: { readonly code: string };
            }
          ).data.code,
          "OPERATION_ABORTED",
        );

        // A's turn is STILL running, unaffected by B's SIGINT!
        assert.equal(
          (await sdk.getTurnStatus({ turnId: detAData.turnId })).turn.status,
          "running",
        );
        writeFileSync(retryGate, "go\n", "utf8");
        const waitA = await runSourceCliCommand({
          args: ["wait", detAData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitA.exitCode, 0, waitA.stderr);
        const waitAData = (
          JSON.parse(waitA.stdout) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly turns: readonly {
                readonly status: string;
                readonly resultText?: string;
              }[];
            };
          }
        ).data;
        assert.equal(waitAData.satisfied, true);
        assert.equal(waitAData.turns[0]?.status, "completed");
        assert.equal(waitAData.turns[0]?.resultText, "CLI_RETRY_COMPLETED");

        // Also verify `star send --detach` + `star send --request-id` retryer SIGINT on the same open session!
        const detSendA = await runSourceCliCommand({
          args: [
            "send",
            detAData.sessionId,
            "-p",
            "cli-send-retry-target",
            "--request-id",
            "req-os-retry-send",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(detSendA.exitCode, 0, detSendA.stderr);
        const detSendData = (
          JSON.parse(detSendA.stdout) as {
            readonly data: {
              readonly turnId: string;
              readonly reused: boolean;
            };
          }
        ).data;
        assert.equal(detSendData.reused, false);

        const procSendB = spawnSourceCli([
          "send",
          detAData.sessionId,
          "-p",
          "cli-send-retry-target",
          "--request-id",
          "req-os-retry-send",
        ]);
        await waitForWaiter(detSendData.turnId);
        procSendB.child.kill("SIGINT");
        const resSendB = await procSendB.closed;
        assert.equal(resSendB.exitCode, 1);

        assert.equal(
          (await sdk.getTurnStatus({ turnId: detSendData.turnId })).turn.status,
          "running",
        );
        writeFileSync(sendRetryGate, "go\n", "utf8");
        const waitSendA = await sdk.waitForTurns({ ids: [detSendData.turnId] });
        assert.equal(waitSendA.turns[0]?.status, "completed");
        assert.equal(
          waitSendA.turns[0]?.resultText,
          "CLI_SEND_RETRY_COMPLETED",
        );
        await sdk.closeSession({ sessionId: detAData.sessionId });

        // 3. Original foreground CLI initiator (reused=false) receives real OS SIGINT ->
        //    interrupts ONLY its own turn while a parallel session continues to completion!
        const parSession = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "cli-parallel-target",
        });

        const procInit = spawnSourceCli([
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "-p",
          "cli-initiator-hang",
        ]);
        const initTurnId = await waitForCondition(async () => {
          const sessions = await sdk.listSessions();
          const candidate = sessions.items.find(
            (s) => s.sessionId !== parSession.session.sessionId,
          );
          return candidate?.latestTurnId;
        });
        await waitForWaiter(initTurnId);
        procInit.child.kill("SIGINT");
        const resInit = await procInit.closed;
        assert.equal(resInit.exitCode, 1);
        const initErrData = (
          JSON.parse(resInit.stderr) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
              readonly status: string;
            };
          }
        ).data;
        assert.equal(initErrData.turnId, initTurnId);
        assert.equal(initErrData.status, "interrupted");

        // `star wait` on an `interrupted` turn exits 0 with satisfied: true.
        const waitInterruptedCli = await runSourceCliCommand({
          args: ["wait", initTurnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitInterruptedCli.exitCode, 0, waitInterruptedCli.stderr);
        assert.equal(
          (
            JSON.parse(waitInterruptedCli.stdout) as {
              readonly data: { readonly satisfied: boolean };
            }
          ).data.satisfied,
          true,
        );

        // `star wait` on a `failed` turn also exits 0 with satisfied: true.
        const failTurnRes = await sdk.sendTurnAndWait({
          sessionId: initErrData.sessionId,
          prompt: "cli-fail-target",
        });
        assert.equal(failTurnRes.turn.status, "failed");
        const waitFailedCli = await runSourceCliCommand({
          args: ["wait", failTurnRes.turn.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitFailedCli.exitCode, 0, waitFailedCli.stderr);
        assert.equal(
          (
            JSON.parse(waitFailedCli.stdout) as {
              readonly data: {
                readonly satisfied: boolean;
                readonly turns: readonly { readonly status: string }[];
              };
            }
          ).data.turns[0]?.status,
          "failed",
        );

        // Release parallel session and verify it completed untouched!
        assert.equal(
          (await sdk.getTurnStatus({ turnId: parSession.turn.turnId })).turn
            .status,
          "running",
        );
        writeFileSync(parallelGate, "go\n", "utf8");
        const parSettled = await sdk.waitForTurns({
          ids: [parSession.turn.turnId],
        });
        assert.equal(parSettled.turns[0]?.status, "completed");
        assert.equal(parSettled.turns[0]?.resultText, "CLI_PARALLEL_COMPLETED");
        await sdk.closeSession({ sessionId: initErrData.sessionId });
        await sdk.closeSession({ sessionId: parSession.session.sessionId });

        // 4. Broken stdout pipe (`EPIPE`) on BOTH `star wait` and `star invoke`:
        //    both exit cleanly with 0 and original turns complete `completed`.
        const pipeWaitInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "cli-pipe-wait",
        });
        const pipeWaitChild = spawnSourceCli(["wait", pipeWaitInv.turn.turnId]);
        await waitForWaiter(pipeWaitInv.turn.turnId);
        pipeWaitChild.child.stdout.destroy();
        writeFileSync(pipeWaitGate, "go\n", "utf8");
        const pipeWaitExit = await pipeWaitChild.closed;
        assert.equal(pipeWaitExit.exitCode, 0, pipeWaitExit.stderr);
        assert.equal(
          (await sdk.getTurnStatus({ turnId: pipeWaitInv.turn.turnId })).turn
            .status,
          "completed",
        );
        await sdk.closeSession({ sessionId: pipeWaitInv.session.sessionId });

        const pipeInvokeChild = spawnSourceCli([
          "invoke",
          "--harness",
          "mcode",
          "--model",
          "acme/shared-model",
          "--workspace",
          "inherit",
          "-p",
          "cli-pipe-invoke",
        ]);
        const pipeInvSession = await waitForCondition(async () => {
          const list = await sdk.listSessions();
          return list.items[0];
        });
        assert.ok(pipeInvSession.latestTurnId !== undefined);
        await waitForWaiter(pipeInvSession.latestTurnId);
        pipeInvokeChild.child.stdout.destroy();
        writeFileSync(pipeInvokeGate, "go\n", "utf8");
        const pipeInvokeExit = await pipeInvokeChild.closed;
        assert.equal(pipeInvokeExit.exitCode, 0, pipeInvokeExit.stderr);
        const pipeInvDone = await sdk.getTurnStatus({
          turnId: pipeInvSession.latestTurnId,
        });
        assert.equal(pipeInvDone.turn.status, "completed");
        assert.equal(pipeInvDone.turn.resultText, "CLI_PIPE_INVOKE_COMPLETED");
        await sdk.closeSession({ sessionId: pipeInvSession.sessionId });

        const pipeLogsInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "cli-pipe-logs",
        });
        let logsStdout = "";
        const pipeLogsChild = spawnSourceCli([
          "logs",
          pipeLogsInv.session.sessionId,
          "--follow",
        ]);
        pipeLogsChild.child.stdout.on("data", (chunk: string) => {
          logsStdout += chunk;
        });
        await waitForCondition(async () =>
          logsStdout.includes("turn.accepted") ? true : undefined,
        );
        pipeLogsChild.child.stdout.destroy();
        writeFileSync(pipeLogsGate, "go\n", "utf8");
        const pipeLogsExit = await pipeLogsChild.closed;
        assert.equal(pipeLogsExit.exitCode, 0, pipeLogsExit.stderr);
        assert.equal(pipeLogsExit.stderr, "");
        const pipeLogsDone = await sdk.waitForTurns({
          ids: [pipeLogsInv.turn.turnId],
        });
        assert.equal(pipeLogsDone.turns[0]?.status, "completed");
        assert.equal(
          pipeLogsDone.turns[0]?.resultText,
          "CLI_PIPE_LOGS_COMPLETED",
        );
        await sdk.closeSession({ sessionId: pipeLogsInv.session.sessionId });

        // 5. Multiple wait observers + milestone log subscriber disconnecting ->
        //    none interrupt the target turn; remaining observers & original turn settle completed.
        const multiInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "cli-multi-target",
        });
        const waiter1Ctrl = new AbortController();
        const logsCtrl = new AbortController();

        const waiter1Rejected = assert.rejects(
          () =>
            sdk.waitForTurns(
              { ids: [multiInv.turn.turnId] },
              { signal: waiter1Ctrl.signal },
            ),
          (err: unknown) =>
            isStarClientError(err) && err.category === "aborted",
        );
        const waiter2Promise = sdk.waitForTurns({
          ids: [multiInv.session.sessionId],
        });
        const waiter3CliPromise = runSourceCliCommand({
          args: ["wait", multiInv.turn.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const logsRejected = assert.rejects(
          async () => {
            for await (const frame of sdk.subscribeMilestones(
              { sessionId: multiInv.session.sessionId, follow: true },
              { signal: logsCtrl.signal },
            )) {
              assert.ok(frame.kind === "milestone" || frame.kind === "control");
              logsCtrl.abort("log-subscriber-disconnect");
            }
          },
          (err: unknown) =>
            isStarClientError(err) && err.category === "aborted",
        );

        await waitForWaiter(multiInv.turn.turnId);
        waiter1Ctrl.abort("waiter1-disconnect");
        await Promise.all([waiter1Rejected, logsRejected]);

        // Wait briefly and ensure turn is still running before releasing gate.
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(
          (await sdk.getTurnStatus({ turnId: multiInv.turn.turnId })).turn
            .status,
          "running",
        );
        writeFileSync(multiGate, "go\n", "utf8");

        const [waiter2Res, waiter3CliRes] = await Promise.all([
          waiter2Promise,
          waiter3CliPromise,
        ]);
        assert.equal(waiter2Res.satisfied, true);
        assert.equal(waiter2Res.turns[0]?.status, "completed");
        assert.equal(waiter2Res.turns[0]?.resultText, "CLI_MULTI_COMPLETED");
        assert.equal(waiter3CliRes.exitCode, 0, waiter3CliRes.stderr);
        assert.equal(
          (
            JSON.parse(waiter3CliRes.stdout) as {
              readonly data: {
                readonly satisfied: boolean;
                readonly turns: readonly {
                  readonly status: string;
                  readonly resultText?: string;
                }[];
              };
            }
          ).data.turns[0]?.resultText,
          "CLI_MULTI_COMPLETED",
        );
        await sdk.closeSession({ sessionId: multiInv.session.sessionId });
      });
    },
  );

  void it(
    "enforces deadlines on stalled IPC, aborts before dispatch POST during handshake and honors settleSignal during dispatch, interrupt and refresh",
    { timeout: 15_000 },
    async (t) => {
      const rootDir = mkdtempSync(path.join(tmpdir(), "star-stub-"));
      const sockDir = mkdtempSync(path.join(tmpdir(), "sws-"));
      const stateDir = path.join(rootDir, "state");
      const socketPath = path.join(sockDir, "d.sock");
      mkdirSync(stateDir, { recursive: true });
      const stateHash = resolveStarPaths(
        { STAR_STATE_DIR: stateDir, STAR_SOCKET_PATH: socketPath },
        rootDir,
      ).stateDirRealpathHash;

      const stubSession = {
        sessionId: "ses_stub_abort",
        nodeId: "stub-node",
        lifecycle: "open" as const,
        summaryStatus: "running" as const,
        executionTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default" as const,
        workspace: {
          mode: "inherit" as const,
          requestedCwd: rootDir,
          effectiveCwd: rootDir,
          keepWorktree: false,
          worktreeRetained: false,
        },
        archiveMode: "local_only" as const,
        nativeContextRecoverable: false,
        turnCount: 1,
        latestTurnId: "trn_stub_abort",
        latestTurnStatus: "running" as const,
        createdAt: "2026-12-14T00:00:00.000Z",
        updatedAt: "2026-12-14T00:00:00.000Z",
      };
      const stubTurn = {
        turnId: "trn_stub_abort",
        sessionId: "ses_stub_abort",
        turnSeq: 1,
        status: "running" as const,
        replyDeliveryStatus: "pending" as const,
        requestedTarget: { harness: "mcode", model: "acme/shared-model" },
        effortSelection: "harness_default" as const,
        promptText: "stub",
        hasTranscriptGap: false,
        startedAt: "2026-12-14T00:00:00.000Z",
      };

      let seenRequests: string[] = [];
      let pendingResponses: http.ServerResponse[] = [];
      let healthzBehavior: "ok" | "hang" | "abort_then_ok" = "ok";
      let dispatchBehavior: "accept_201" | "hang" = "accept_201";
      let interruptBehavior: "stopping_200" | "hang" = "stopping_200";
      let statusBehavior: "ok" | "hang" = "ok";
      let onHealthzHit: (() => void) | undefined;
      let onDispatchHit: (() => void) | undefined;
      let onWaitHit: ((res: http.ServerResponse) => void) | undefined;
      let onInterruptHit: (() => void) | undefined;
      let onHealthzAbortThenOk: (() => void) | undefined;

      const healthzPayload = JSON.stringify({
        status: "ok",
        protocolVersion: LOCAL_IPC_PROTOCOL_VERSION,
        pid: process.pid,
        nodeId: "stub-node",
        daemonInstanceId: "dmn_stub_abort",
        stateDirRealpathHash: stateHash,
      });

      const server = http.createServer((req, res) => {
        const pathname = new URL(req.url ?? "/", "http://star.local").pathname;
        seenRequests.push(`${req.method ?? "GET"} ${pathname}`);
        res.on("close", () => {
          pendingResponses = pendingResponses.filter((r) => r !== res);
        });

        if (pathname === "/healthz") {
          onHealthzHit?.();
          if (healthzBehavior === "hang") {
            pendingResponses.push(res);
            return;
          }
          if (healthzBehavior === "abort_then_ok") {
            onHealthzAbortThenOk?.();
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(healthzPayload);
          return;
        }

        if (
          pathname === "/v1/sessions/invoke" ||
          pathname === `/v1/sessions/${stubSession.sessionId}/turns`
        ) {
          onDispatchHit?.();
          if (dispatchBehavior === "hang") {
            pendingResponses.push(res);
            return;
          }
          res.writeHead(201, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              session: stubSession,
              turn: stubTurn,
              idempotentReplay: false,
              reused: false,
            }),
          );
          return;
        }

        if (pathname === "/v1/turns/wait") {
          onWaitHit?.(res);
          if (!res.writableEnded) pendingResponses.push(res);
          return;
        }

        if (pathname === "/v1/interrupt") {
          onInterruptHit?.();
          if (interruptBehavior === "hang") {
            pendingResponses.push(res);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              turnId: stubTurn.turnId,
              sessionId: stubSession.sessionId,
              status: "stopping",
            }),
          );
          return;
        }

        if (
          pathname === `/v1/turns/${stubTurn.turnId}/status` ||
          pathname === `/v1/sessions/${stubSession.sessionId}/status`
        ) {
          if (statusBehavior === "hang") {
            pendingResponses.push(res);
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              pathname.includes("/turns/")
                ? {
                    kind: "turn",
                    session: stubSession,
                    workspaceScope: "session",
                    turn: { ...stubTurn, status: "stopping" },
                    toolCallsCount: 0,
                    archiveSync: {
                      scope: "session",
                      archiveMode: "local_only",
                      state: "local_only",
                      pendingCount: 0,
                      pendingBytes: 0,
                    },
                  }
                : {
                    kind: "session",
                    session: stubSession,
                    workspaceScope: "session",
                    latestTurn: { ...stubTurn, status: "stopping" },
                    toolCallsCount: 0,
                    transcriptGapsCount: 0,
                    archiveSync: {
                      scope: "session",
                      archiveMode: "local_only",
                      state: "local_only",
                      pendingCount: 0,
                      pendingBytes: 0,
                    },
                  },
            ),
          );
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
        for (const res of pendingResponses) {
          res.destroy();
        }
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
        STAR_STATE_DIR: stateDir,
        STAR_SOCKET_PATH: socketPath,
      };
      delete env.STAR_MANAGED;
      const sdk = createStarClientFromSubpath({ env, cwd: rootDir });

      const unobserved = {
        satisfied: false,
        mode: "any",
        timedOut: true,
        turns: [],
        pendingTurnIds: [],
        unknownTurnIds: [],
        blockedByUnknown: false,
      };
      for (const stage of ["health", "wait"] as const) {
        healthzBehavior = stage === "health" ? "hang" : "ok";
        seenRequests = [];
        const result = await sdk.waitForTurns(
          { ids: [stubSession.sessionId], mode: "any", timeoutMs: 150 },
          { signal: AbortSignal.timeout(1500) },
        );
        assert.deepStrictEqual(result, unobserved);
        assert.ok(seenRequests.includes("GET /healthz"));
        assert.equal(
          seenRequests.includes("POST /v1/turns/wait"),
          stage === "wait",
        );
        assert.ok(!seenRequests.includes("POST /v1/interrupt"));
        await waitForCondition(() =>
          pendingResponses.length === 0 ? true : undefined,
        );
      }

      const snapshot = {
        ...unobserved,
        mode: "all",
        turns: [stubTurn],
        pendingTurnIds: [stubTurn.turnId],
      };
      let partialSent = false;
      onWaitHit = (res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(snapshot));
        onWaitHit = (next) => {
          partialSent = true;
          next.writeHead(200, { "content-type": "application/json" });
          next.write('{"turns":[');
        };
      };
      const partial = await sdk.waitForTurns(
        { ids: [stubSession.sessionId], pollSliceMs: 20, timeoutMs: 250 },
        { signal: AbortSignal.timeout(1500) },
      );
      assert.deepStrictEqual(partial, snapshot);
      assert.ok(partialSent);
      await waitForCondition(() =>
        pendingResponses.length === 0 ? true : undefined,
      );
      onWaitHit = undefined;

      statusBehavior = "hang";
      seenRequests = [];
      const accepted = await sdk.invokeAndWait(
        {
          ...stubSession.executionTarget,
          workspace: "inherit",
          prompt: "wait-timeout",
          timeoutMs: 150,
          interruptOnAbort: true,
        },
        { settleSignal: AbortSignal.timeout(1500) },
      );
      assert.equal(accepted.session.sessionId, stubSession.sessionId);
      assert.deepStrictEqual(accepted.turn, stubTurn);
      assert.deepStrictEqual(accepted.wait, { ...unobserved, mode: "all" });
      assert.ok(!seenRequests.includes("POST /v1/interrupt"));
      assert.ok(!seenRequests.some((req) => req.endsWith("/status")));

      onWaitHit = (res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...snapshot,
            satisfied: true,
            timedOut: false,
            pendingTurnIds: [],
            turns: [
              {
                ...stubTurn,
                status: "completed",
                replyDeliveryStatus: "delivered",
                resultText: "done",
              },
            ],
          }),
        );
      };
      const completed = await sdk.sendTurnAndWait(
        {
          sessionId: stubSession.sessionId,
          prompt: "refresh-timeout",
          timeoutMs: 200,
        },
        { signal: AbortSignal.timeout(1500) },
      );
      assert.ok(
        seenRequests.includes(
          `GET /v1/sessions/${stubSession.sessionId}/status`,
        ),
      );
      assert.equal(completed.session.sessionId, stubSession.sessionId);
      assert.equal(completed.turn.resultText, "done");
      assert.equal(completed.wait.timedOut, false);
      assert.equal(completed.wait.satisfied, true);
      onWaitHit = undefined;
      statusBehavior = "ok";

      const cliTimeout = await runSourceCliCommand({
        args: ["wait", stubSession.sessionId, "--any", "--timeout-ms", "150"],
        cwd: rootDir,
        env,
        signal: AbortSignal.timeout(4000),
      });
      assert.equal(cliTimeout.exitCode, 1);
      assert.equal(cliTimeout.stdout, "");
      const { variant, data } = JSON.parse(cliTimeout.stderr) as {
        variant: string;
        data: { recommendedAction: string };
      };
      assert.equal(variant, "unsettled");
      assert.match(data.recommendedAction, /No turn status was received/);
      assert.deepStrictEqual(data, {
        ...unobserved,
        recommendedAction: data.recommendedAction,
      });

      // 1a. Signal aborting while /healthz is stalled MUST abort without sending POST /v1/sessions/invoke.
      seenRequests = [];
      healthzBehavior = "hang";
      const healthzHangCtrl = new AbortController();
      let healthzHitResolve!: () => void;
      const healthzHitPromise = new Promise<void>((resolve) => {
        healthzHitResolve = resolve;
      });
      onHealthzHit = () => {
        healthzHitResolve();
      };
      const invokeHangHealthz = sdk.invokeAndWait(
        {
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "abort-during-healthz",
          interruptOnAbort: true,
        },
        { signal: healthzHangCtrl.signal },
      );
      await healthzHitPromise;
      const hStart = Date.now();
      healthzHangCtrl.abort("SIGINT");
      await assert.rejects(
        () => invokeHangHealthz,
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "aborted" &&
          err.code === "OPERATION_ABORTED",
      );
      assert.ok(Date.now() - hStart < 500);
      assert.deepStrictEqual(seenRequests, ["GET /healthz"]);

      // 1b. Signal aborting right as /healthz replies 200 MUST still abort before sending POST /v1/sessions/:id/turns.
      seenRequests = [];
      healthzBehavior = "abort_then_ok";
      const postConnectCtrl = new AbortController();
      onHealthzHit = undefined;
      onHealthzAbortThenOk = () => {
        postConnectCtrl.abort("SIGINT");
      };
      await assert.rejects(
        () =>
          sdk.sendTurnAndWait(
            {
              sessionId: stubSession.sessionId,
              prompt: "abort-right-after-healthz",
              interruptOnAbort: true,
            },
            { signal: postConnectCtrl.signal },
          ),
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "aborted" &&
          err.code === "OPERATION_ABORTED",
      );
      assert.deepStrictEqual(seenRequests, ["GET /healthz"]);
      onHealthzAbortThenOk = undefined;

      // 2. When dispatch POST hangs in-flight, signal (SIGINT #1) continues waiting for acceptance,
      //    and settleSignal (SIGINT #2) immediately aborts the hanging IPC POST.
      for (const mode of ["invoke", "send"] as const) {
        seenRequests = [];
        healthzBehavior = "ok";
        dispatchBehavior = "hang";
        const sig1 = new AbortController();
        const sig2 = new AbortController();
        let dispatchHitResolve!: () => void;
        const dispatchHit = new Promise<void>((resolve) => {
          dispatchHitResolve = resolve;
        });
        onDispatchHit = () => {
          dispatchHitResolve();
        };
        let settledEarly = false;
        const callPromise = (
          mode === "invoke"
            ? sdk.invokeAndWait(
                {
                  harness: "mcode",
                  model: "acme/shared-model",
                  workspace: "inherit",
                  prompt: "hanging-post",
                  interruptOnAbort: true,
                },
                { signal: sig1.signal, settleSignal: sig2.signal },
              )
            : sdk.sendTurnAndWait(
                {
                  sessionId: stubSession.sessionId,
                  prompt: "hanging-post",
                  interruptOnAbort: true,
                },
                { signal: sig1.signal, settleSignal: sig2.signal },
              )
        ).finally(() => {
          settledEarly = true;
        });
        await dispatchHit;
        sig1.abort("SIGINT");
        await new Promise((r) => setTimeout(r, 40));
        assert.equal(
          settledEarly,
          false,
          "First signal should wait for in-flight dispatch receipt before aborting",
        );
        const s2Start = Date.now();
        sig2.abort("SIGINT");
        await assert.rejects(
          () => callPromise,
          (err: unknown) =>
            isStarClientError(err) &&
            err.category === "aborted" &&
            err.code === "OPERATION_ABORTED",
        );
        assert.ok(Date.now() - s2Start < 500);
        onDispatchHit = undefined;
      }

      // 3. When POST /v1/interrupt hangs, settleSignal immediately aborts interrupt IPC without hanging.
      seenRequests = [];
      healthzBehavior = "ok";
      dispatchBehavior = "accept_201";
      interruptBehavior = "hang";
      const intSig1 = new AbortController();
      const intSig2 = new AbortController();
      let waitHitResolve!: () => void;
      const waitHit = new Promise<void>((resolve) => {
        waitHitResolve = resolve;
      });
      onWaitHit = () => {
        waitHitResolve();
      };
      let interruptHitResolve!: () => void;
      const interruptHit = new Promise<void>((resolve) => {
        interruptHitResolve = resolve;
      });
      onInterruptHit = () => {
        interruptHitResolve();
      };
      const hangInterruptPromise = sdk.invokeAndWait(
        {
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "hang-interrupt",
          interruptOnAbort: true,
        },
        { signal: intSig1.signal, settleSignal: intSig2.signal },
      );
      await waitHit;
      intSig1.abort("SIGINT");
      await interruptHit;
      const intS2Start = Date.now();
      intSig2.abort("SIGINT");
      await assert.rejects(
        () => hangInterruptPromise,
        (err: unknown) =>
          isStarClientError(err) &&
          err.category === "aborted" &&
          err.details?.existingTurnId === stubTurn.turnId &&
          err.details?.existingSessionId === stubSession.sessionId,
      );
      assert.ok(Date.now() - intS2Start < 500);
      onInterruptHit = undefined;

      // The caller requested an interrupt, but the daemon never acknowledged it.
      const cancel = new AbortController();
      onWaitHit = () => cancel.abort();
      seenRequests = [];
      const expired = await sdk.invokeAndWait(
        {
          ...stubSession.executionTarget,
          workspace: "inherit",
          prompt: "interrupt-deadline",
          interruptOnAbort: true,
          timeoutMs: 250,
        },
        { signal: cancel.signal, settleSignal: AbortSignal.timeout(2000) },
      );
      assert.ok(seenRequests.includes("POST /v1/interrupt"));
      assert.deepStrictEqual(expired.turn, stubTurn);
      assert.deepStrictEqual(expired.wait, { ...unobserved, mode: "all" });
      onWaitHit = undefined;

      // 4. When settleWait is aborted by settleSignal AND status endpoints hang,
      //    dispatchAndWait MUST NOT hang on unguarded blocking status readbacks.
      seenRequests = [];
      healthzBehavior = "ok";
      dispatchBehavior = "accept_201";
      interruptBehavior = "stopping_200";
      statusBehavior = "hang";
      const swSig1 = new AbortController();
      const swSig2 = new AbortController();
      let waitCount = 0;
      let firstWaitResolve!: () => void;
      let secondWaitResolve!: () => void;
      const firstWaitHit = new Promise<void>((resolve) => {
        firstWaitResolve = resolve;
      });
      const secondWaitHit = new Promise<void>((resolve) => {
        secondWaitResolve = resolve;
      });
      onWaitHit = () => {
        waitCount += 1;
        if (waitCount === 1) {
          firstWaitResolve();
        } else if (waitCount === 2) {
          secondWaitResolve();
        }
      };
      const hangStatusPromise = sdk.invokeAndWait(
        {
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "hang-settle-status",
          interruptOnAbort: true,
        },
        { signal: swSig1.signal, settleSignal: swSig2.signal },
      );
      await firstWaitHit;
      swSig1.abort("SIGINT");
      await secondWaitHit;
      const swS2Start = Date.now();
      swSig2.abort("SIGINT");
      const degraded = await hangStatusPromise;
      assert.ok(Date.now() - swS2Start < 500);
      assert.equal(degraded.turn.turnId, stubTurn.turnId);
      assert.equal(degraded.turn.status, "stopping");
      assert.equal(degraded.wait.satisfied, false);
      assert.deepStrictEqual(degraded.wait.pendingTurnIds, [stubTurn.turnId]);
      assert.equal(
        seenRequests.some((req) => req.includes("/status")),
        false,
        "Already-aborted settleSignal must not initiate blocking status readbacks",
      );
    },
  );

  void it(
    "enforces wait --timeout-ms as an overall deadline without interrupting targets, preserves pinning and --any pendingTurnIds, settles all terminal statuses, and distinguishes unknown vs timeout",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const gateA1 = path.join(envCtx.rootDir, "deadline-a1.gate");
        const intMarkerA1 = path.join(envCtx.rootDir, "deadline-a1.int");
        const gateC1 = path.join(envCtx.rootDir, "deadline-c1.gate");
        const gateC2 = path.join(envCtx.rootDir, "deadline-c2.gate");
        const gateD1 = path.join(envCtx.rootDir, "deadline-d1.gate");
        const gateE1 = path.join(envCtx.rootDir, "deadline-e1.gate");
        const gateInt = path.join(envCtx.rootDir, "deadline-int.gate");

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
              matchPrompt: "dl-a1",
              waitForFileBeforeTurnComplete: gateA1,
              interruptStartedFile: intMarkerA1,
              resultText: "DL_A1_DONE",
            },
            {
              matchPrompt: "dl-c1",
              waitForFileBeforeTurnComplete: gateC1,
              resultText: "DL_C1_DONE",
            },
            {
              matchPrompt: "dl-c2",
              waitForFileBeforeTurnComplete: gateC2,
              resultText: "DL_C2_DONE",
            },
            {
              matchPrompt: "dl-d1",
              waitForFileBeforeTurnComplete: gateD1,
              resultText: "DL_D1_DONE",
            },
            {
              matchPrompt: "dl-e1",
              waitForFileBeforeTurnComplete: gateE1,
              resultText: "DL_E1_DONE",
            },
            {
              matchPrompt: "dl-fail",
              failTurn: {
                rpcCode: 500,
                message: "simulated deadline wait failure",
              },
            },
            {
              matchPrompt: "dl-int",
              waitForFileBeforeTurnComplete: gateInt,
              hangUntilInterrupt: true,
            },
            {
              matchPrompt: "dl-orphan",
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
        const daemonClient = await envCtx.getDaemonClient();

        // 1. SDK rejects invalid numeric timeoutMs values (non-integer, non-finite, unsafe overflow).
        for (const badTimeout of [
          0,
          -1,
          1.5,
          Number.NaN,
          Number.POSITIVE_INFINITY,
          Number.MAX_SAFE_INTEGER + 1,
        ]) {
          await assert.rejects(
            () =>
              sdk.waitForTurns({
                ids: ["ses_valid"],
                timeoutMs: badTimeout,
              }),
            (err: unknown) =>
              isStarClientError(err) &&
              err.category === "invalid_argument" &&
              err.code === "INVALID_ARGUMENT",
          );
        }

        // 2. Single turn & session deadline via CLI + SDK overall deadline across poll slices without interrupting.
        const invA = await runSourceCliCommand({
          args: [
            "invoke",
            "--harness",
            "mcode",
            "--model",
            "acme/shared-model",
            "--workspace",
            "inherit",
            "-p",
            "dl-a1",
            "--detach",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(invA.exitCode, 0, invA.stderr);
        const invAData = (
          JSON.parse(invA.stdout) as {
            readonly data: {
              readonly sessionId: string;
              readonly turnId: string;
            };
          }
        ).data;

        // 2a. SDK: overall deadline across multiple short pollSlices (40ms * N >= 180ms) AND short overall deadline truncating a long pollSlice (30_000ms).
        const multiSliceStart = Date.now();
        const multiSliceTimeout = await sdk.waitForTurns({
          ids: [invAData.turnId],
          pollSliceMs: 40,
          timeoutMs: 180,
        });
        const multiSliceElapsed = Date.now() - multiSliceStart;
        assert.equal(multiSliceTimeout.satisfied, false);
        assert.equal(multiSliceTimeout.timedOut, true);
        assert.equal(multiSliceTimeout.blockedByUnknown, false);
        assert.deepStrictEqual(multiSliceTimeout.pendingTurnIds, [
          invAData.turnId,
        ]);
        assert.ok(
          multiSliceElapsed >= 175,
          `Expected multi-slice overall deadline >= 180ms (not single 40ms slice), got ${String(multiSliceElapsed)}ms`,
        );

        const longSliceStart = Date.now();
        const longSliceTimeout = await sdk.waitForTurns({
          ids: [invAData.turnId],
          pollSliceMs: 30_000,
          timeoutMs: 120,
        });
        assert.equal(longSliceTimeout.satisfied, false);
        assert.equal(longSliceTimeout.timedOut, true);
        assert.ok(
          Date.now() - longSliceStart < 5000,
          "Overall timeoutMs must bound long pollSliceMs instead of waiting 30s",
        );

        // 2b. CLI `star wait <turnId> --timeout-ms 120` & `star wait <sessionId> --timeout-ms 120` exit 1 (`unsettled`) without interrupting.
        for (const target of [invAData.turnId, invAData.sessionId] as const) {
          const waitTimeoutCli = await runSourceCliCommand({
            args: ["wait", target, "--timeout-ms", "120"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(waitTimeoutCli.exitCode, 1);
          assert.equal(waitTimeoutCli.stdout, "");
          const errDoc = JSON.parse(waitTimeoutCli.stderr) as {
            readonly variant: string;
            readonly data: {
              readonly satisfied: boolean;
              readonly timedOut: boolean;
              readonly blockedByUnknown: boolean;
              readonly pendingTurnIds: readonly string[];
              readonly turns: readonly {
                readonly turnId: string;
                readonly status: string;
              }[];
            };
          };
          assert.equal(errDoc.variant, "unsettled");
          assert.equal(errDoc.data.satisfied, false);
          assert.equal(errDoc.data.timedOut, true);
          assert.equal(errDoc.data.blockedByUnknown, false);
          assert.deepStrictEqual(errDoc.data.pendingTurnIds, [invAData.turnId]);
          assert.equal(errDoc.data.turns[0]?.turnId, invAData.turnId);
          assert.equal(errDoc.data.turns[0]?.status, "running");
        }

        // Verify zero interrupt requests were sent and the same turn is still running.
        assert.equal(existsSync(intMarkerA1), false);
        const statusStillRunning = await runSourceCliCommand({
          args: ["status", invAData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusStillRunning.exitCode, 0, statusStillRunning.stderr);
        assert.equal(
          (
            JSON.parse(statusStillRunning.stdout) as {
              readonly data: { readonly turn: { readonly status: string } };
            }
          ).data.turn.status,
          "running",
        );
        const logsBeforeRelease = await runSourceCliCommand({
          args: ["logs", invAData.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(logsBeforeRelease.exitCode, 0);
        assert.equal(
          logsBeforeRelease.stdout.includes("interrupt_requested"),
          false,
        );

        // Release gate, then call `star wait` WITHOUT `--timeout-ms` (default behavior) -> exits 0 with completed result.
        writeFileSync(gateA1, "go\n", "utf8");
        const waitAfterRelease = await runSourceCliCommand({
          args: ["wait", invAData.sessionId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitAfterRelease.exitCode, 0, waitAfterRelease.stderr);
        const waitAfterReleaseData = (
          JSON.parse(waitAfterRelease.stdout) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly timedOut: boolean;
              readonly pendingTurnIds: readonly string[];
              readonly turns: readonly {
                readonly turnId: string;
                readonly status: string;
                readonly resultText?: string;
              }[];
            };
          }
        ).data;
        assert.equal(waitAfterReleaseData.satisfied, true);
        assert.equal(waitAfterReleaseData.timedOut, false);
        assert.deepStrictEqual(waitAfterReleaseData.pendingTurnIds, []);
        assert.equal(waitAfterReleaseData.turns[0]?.turnId, invAData.turnId);
        assert.equal(waitAfterReleaseData.turns[0]?.status, "completed");
        assert.equal(waitAfterReleaseData.turns[0]?.resultText, "DL_A1_DONE");

        // 3. Multi-target default `all` vs `--any`, target pinning across follow-up send, and `--any` continuation via `pendingTurnIds`.
        const invC = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "dl-c1",
        });
        const invD = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "dl-d1",
        });
        const invE = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "dl-e1",
        });

        const multiAllTimeout = await runSourceCliCommand({
          args: [
            "wait",
            invC.session.sessionId,
            invD.turn.turnId,
            "--timeout-ms",
            "120",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(multiAllTimeout.exitCode, 1);
        const multiAllTimeoutData = (
          JSON.parse(multiAllTimeout.stderr) as {
            readonly data: {
              readonly mode: string;
              readonly satisfied: boolean;
              readonly timedOut: boolean;
              readonly pendingTurnIds: readonly string[];
            };
          }
        ).data;
        assert.equal(multiAllTimeoutData.mode, "all");
        assert.equal(multiAllTimeoutData.satisfied, false);
        assert.equal(multiAllTimeoutData.timedOut, true);
        assert.deepStrictEqual(multiAllTimeoutData.pendingTurnIds, [
          invC.turn.turnId,
          invD.turn.turnId,
        ]);

        // Pinning check: start `wait <ses_C> <trn_D1> --timeout-ms 15000`, settle C1 & dispatch running C2, then settle D1.
        const pinnedAllPromise = runSourceCliCommand({
          args: [
            "wait",
            invC.session.sessionId,
            invD.turn.turnId,
            "--timeout-ms",
            "15000",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        await waitForCondition(async () => {
          const res = await daemonClient.v1.turns.waiters.$get();
          if (res.status !== 200) return undefined;
          const payload = await res.json();
          return payload.turnIds.includes(invC.turn.turnId) &&
            payload.turnIds.includes(invD.turn.turnId)
            ? true
            : undefined;
        });

        writeFileSync(gateC1, "go\n", "utf8");
        await waitForCondition(async () => {
          const st = await sdk.getTurnStatus({ turnId: invC.turn.turnId });
          return st.turn.status === "completed" ? true : undefined;
        });
        const sentC2 = await sdk.sendTurn({
          sessionId: invC.session.sessionId,
          prompt: "dl-c2",
        });
        writeFileSync(gateD1, "go\n", "utf8");

        const pinnedAllRes = await pinnedAllPromise;
        assert.equal(pinnedAllRes.exitCode, 0, pinnedAllRes.stderr);
        const pinnedAllData = (
          JSON.parse(pinnedAllRes.stdout) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly turns: readonly { readonly turnId: string }[];
            };
          }
        ).data;
        assert.equal(pinnedAllData.satisfied, true);
        assert.deepStrictEqual(
          pinnedAllData.turns.map((turn) => turn.turnId),
          [invC.turn.turnId, invD.turn.turnId],
        );
        assert.equal(
          (await sdk.getTurnStatus({ turnId: sentC2.turn.turnId })).turn.status,
          "running",
        );

        // `--any` mode: timeout when both running, then satisfy when C2 completes while E1 keeps running, then continue waiting via returned `pendingTurnIds`.
        const anyTimeoutCli = await runSourceCliCommand({
          args: [
            "wait",
            "--any",
            invC.session.sessionId,
            invE.turn.turnId,
            "--timeout-ms",
            "120",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(anyTimeoutCli.exitCode, 1);
        const anyTimeoutData = (
          JSON.parse(anyTimeoutCli.stderr) as {
            readonly data: {
              readonly mode: string;
              readonly satisfied: boolean;
              readonly timedOut: boolean;
              readonly pendingTurnIds: readonly string[];
            };
          }
        ).data;
        assert.equal(anyTimeoutData.mode, "any");
        assert.equal(anyTimeoutData.satisfied, false);
        assert.equal(anyTimeoutData.timedOut, true);
        assert.deepStrictEqual(anyTimeoutData.pendingTurnIds, [
          sentC2.turn.turnId,
          invE.turn.turnId,
        ]);

        const anyWaitPromise = runSourceCliCommand({
          args: [
            "wait",
            "--any",
            invC.session.sessionId,
            invE.turn.turnId,
            "--timeout-ms",
            "15000",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        await waitForCondition(async () => {
          const res = await daemonClient.v1.turns.waiters.$get();
          if (res.status !== 200) return undefined;
          const payload = await res.json();
          return payload.turnIds.includes(sentC2.turn.turnId) &&
            payload.turnIds.includes(invE.turn.turnId)
            ? true
            : undefined;
        });
        writeFileSync(gateC2, "go\n", "utf8");
        const anyWaitRes = await anyWaitPromise;
        assert.equal(anyWaitRes.exitCode, 0, anyWaitRes.stderr);
        const anyWaitData = (
          JSON.parse(anyWaitRes.stdout) as {
            readonly data: {
              readonly mode: string;
              readonly satisfied: boolean;
              readonly timedOut: boolean;
              readonly pendingTurnIds: readonly string[];
              readonly turns: readonly {
                readonly turnId: string;
                readonly status: string;
              }[];
            };
          }
        ).data;
        assert.equal(anyWaitData.mode, "any");
        assert.equal(anyWaitData.satisfied, true);
        assert.equal(anyWaitData.timedOut, false);
        assert.deepStrictEqual(anyWaitData.pendingTurnIds, [invE.turn.turnId]);
        assert.equal(
          anyWaitData.turns.find((x) => x.turnId === sentC2.turn.turnId)
            ?.status,
          "completed",
        );

        // E1 is still running and its returned pendingTurnId can be waited on directly.
        assert.equal(
          (await sdk.getTurnStatus({ turnId: invE.turn.turnId })).turn.status,
          "running",
        );
        const pendingId = anyWaitData.pendingTurnIds[0]!;
        const followUpTimeout = await runSourceCliCommand({
          args: ["wait", pendingId, "--timeout-ms", "120"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(followUpTimeout.exitCode, 1);

        writeFileSync(gateE1, "go\n", "utf8");
        const followUpDone = await runSourceCliCommand({
          args: ["wait", pendingId, "--timeout-ms", "5000"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(followUpDone.exitCode, 0, followUpDone.stderr);

        // 4. All 4 terminal statuses (`completed`, `failed`, `interrupted`, `lost`) satisfy wait (exit 0) preserving status & error,
        //    and `unknown` (`blockedByUnknown: true, timedOut: false`) is distinguished from timeout.
        const failedInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "dl-fail",
        });
        await sdk.waitForTurns({ ids: [failedInv.turn.turnId] });

        const intInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "dl-int",
        });
        await sdk.interrupt({ id: intInv.turn.turnId });
        const intDone = await runSourceCliCommand({
          args: ["wait", intInv.turn.turnId, "--timeout-ms", "5000"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(intDone.exitCode, 0, intDone.stderr);

        const orphanInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "dl-orphan",
        });
        const orphanPid = await waitForCondition(async () => {
          const diag = await envCtx.readDiagnostics();
          return diag?.workerPool.managedProcesses.find(
            (proc) => proc.activeSessions > 0 && proc.idleSince === undefined,
          )?.pid;
        });

        // Cleanly close settled sessions before killing daemon to create the `unknown` -> `lost` scenario.
        for (const sid of [
          invAData.sessionId,
          invC.session.sessionId,
          invD.session.sessionId,
          invE.session.sessionId,
          failedInv.session.sessionId,
          intInv.session.sessionId,
        ]) {
          await sdk.closeSession({ sessionId: sid });
        }

        await envCtx.killDaemonForcefully();

        // While orphan worker is still alive, wait returns immediately (`blockedByUnknown: true, timedOut: false`).
        const unkStart = Date.now();
        const waitUnkCli = await runSourceCliCommand({
          args: ["wait", orphanInv.turn.turnId, "--timeout-ms", "5000"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(waitUnkCli.exitCode, 1);
        assert.ok(
          Date.now() - unkStart < 3000,
          "blockedByUnknown must return immediately without waiting for timeoutMs",
        );
        const unkData = (
          JSON.parse(waitUnkCli.stderr) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly blockedByUnknown: boolean;
              readonly timedOut: boolean;
              readonly unknownTurnIds: readonly string[];
            };
          }
        ).data;
        assert.equal(unkData.satisfied, false);
        assert.equal(unkData.blockedByUnknown, true);
        assert.equal(unkData.timedOut, false);
        assert.deepStrictEqual(unkData.unknownTurnIds, [orphanInv.turn.turnId]);

        // Kill orphan worker so `wait` settles `unknown` -> `lost`, then verify all 4 terminal statuses together.
        try {
          process.kill(-orphanPid, "SIGKILL");
        } catch {
          process.kill(orphanPid, "SIGKILL");
        }
        await waitForCondition(() => {
          try {
            process.kill(orphanPid, 0);
            return undefined;
          } catch {
            return true;
          }
        });

        const sdkAfterRestart = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const settledAllFour = await runSourceCliCommand({
          args: [
            "wait",
            invAData.turnId,
            failedInv.turn.turnId,
            intInv.turn.turnId,
            orphanInv.turn.turnId,
            "--timeout-ms",
            "5000",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(settledAllFour.exitCode, 0, settledAllFour.stderr);
        const allFourData = (
          JSON.parse(settledAllFour.stdout) as {
            readonly data: {
              readonly satisfied: boolean;
              readonly timedOut: boolean;
              readonly blockedByUnknown: boolean;
              readonly turns: readonly {
                readonly turnId: string;
                readonly status: string;
                readonly error?: {
                  readonly code: string;
                  readonly message: string;
                };
              }[];
            };
          }
        ).data;
        assert.equal(allFourData.satisfied, true);
        assert.equal(allFourData.timedOut, false);
        assert.equal(allFourData.blockedByUnknown, false);

        const byId = new Map(
          allFourData.turns.map((turn) => [turn.turnId, turn]),
        );
        assert.equal(byId.get(invAData.turnId)?.status, "completed");
        assert.equal(byId.get(failedInv.turn.turnId)?.status, "failed");
        assert.ok(
          byId
            .get(failedInv.turn.turnId)
            ?.error?.message.includes("simulated deadline wait failure"),
        );
        assert.equal(byId.get(intInv.turn.turnId)?.status, "interrupted");
        assert.equal(byId.get(orphanInv.turn.turnId)?.status, "lost");
        assert.ok(byId.get(orphanInv.turn.turnId)?.error?.code !== undefined);

        for (const sid of [
          failedInv.session.sessionId,
          intInv.session.sessionId,
          orphanInv.session.sessionId,
        ]) {
          await sdkAfterRestart.closeSession({ sessionId: sid });
        }
      });
    },
  );

  void it(
    "renders clear text output for wait deadline timeouts, pending turns, unknown blockers, and terminal errors, and honors --timeout-ms in a real CLI process",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const textGate = path.join(envCtx.rootDir, "text-wait.gate");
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
              matchPrompt: "text-done",
              resultText: "DONE",
            },
            {
              matchPrompt: "text-gated",
              waitForFileBeforeTurnComplete: textGate,
              resultText: "RELEASED",
            },
            {
              matchPrompt: "text-fail",
              failTurn: {
                rpcCode: 500,
                message: "boom in\nwait text",
              },
            },
          ],
        });

        const sdk = createStarClientFromSubpath({
          env: envCtx.env,
          cwd: envCtx.repoDir,
        });
        const doneInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "text-done",
        });
        await sdk.waitForTurns({ ids: [doneInv.turn.turnId] });

        const failInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "text-fail",
        });
        const waitedFail = await sdk.waitForTurns({
          ids: [failInv.turn.turnId],
        });

        const gatedInv = await sdk.invoke({
          harness: "mcode",
          model: "acme/shared-model",
          workspace: "inherit",
          prompt: "text-gated",
        });

        // 1. Timeout text output clearly identifies satisfied=false, timedOut=true, blockedByUnknown=false, PendingTurns, and per-turn statuses.
        const timeoutText = await runSourceCliCommand({
          args: [
            "wait",
            doneInv.turn.turnId,
            gatedInv.turn.turnId,
            "--timeout-ms",
            "120",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(timeoutText.exitCode, 1);
        assert.equal(timeoutText.stdout, "");
        assert.match(timeoutText.stderr, /satisfied=false/);
        assert.match(timeoutText.stderr, /timedOut=true/);
        assert.match(timeoutText.stderr, /blockedByUnknown=false/);
        const pendingLine = timeoutText.stderr
          .split("\n")
          .find((line) => line.startsWith("PendingTurns:"));
        assert.ok(
          pendingLine !== undefined,
          `Expected PendingTurns line in:\n${timeoutText.stderr}`,
        );
        assert.ok(pendingLine.includes(gatedInv.turn.turnId));
        assert.equal(pendingLine.includes(doneInv.turn.turnId), false);
        assert.ok(
          timeoutText.stderr.includes(
            `${doneInv.turn.turnId} (${doneInv.session.sessionId}): completed`,
          ),
        );
        assert.ok(
          timeoutText.stderr.includes(
            `${gatedInv.turn.turnId} (${gatedInv.session.sessionId}): running`,
          ),
        );

        // 2. `--any` satisfied while another turn stays running lists PendingTurns in text stdout.
        const anyText = await runSourceCliCommand({
          args: [
            "wait",
            "--any",
            doneInv.turn.turnId,
            gatedInv.turn.turnId,
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(anyText.exitCode, 0, anyText.stderr);
        assert.equal(anyText.stderr, "");
        assert.match(anyText.stdout, /satisfied=true/);
        assert.match(anyText.stdout, /timedOut=false/);
        assert.match(anyText.stdout, /blockedByUnknown=false/);
        const anyPendingLine = anyText.stdout
          .split("\n")
          .find((line) => line.startsWith("PendingTurns:"));
        assert.ok(
          anyPendingLine !== undefined &&
            anyPendingLine.includes(gatedInv.turn.turnId),
          `Expected PendingTurns in --any stdout:\n${anyText.stdout}`,
        );

        // 3. Real spawned CLI subprocess (`src/cli.ts`) honors `--timeout-ms` and falls back to full wait when omitted.
        const cliScript = path.join(packageRoot, "src", "cli.ts");
        const realSpawnTimeout = await spawnCliProcess({
          executable: process.execPath,
          prefix: [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            cliScript,
          ],
          args: ["wait", gatedInv.turn.turnId, "--timeout-ms", "120"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(realSpawnTimeout.exitCode, 1);
        assert.equal(
          (
            JSON.parse(realSpawnTimeout.stderr) as {
              readonly data: {
                readonly satisfied: boolean;
                readonly timedOut: boolean;
                readonly pendingTurnIds: readonly string[];
              };
            }
          ).data.timedOut,
          true,
        );

        writeFileSync(textGate, "go\n", "utf8");
        const realSpawnDone = await spawnCliProcess({
          executable: process.execPath,
          prefix: [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            cliScript,
          ],
          args: ["wait", gatedInv.turn.turnId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(realSpawnDone.exitCode, 0, realSpawnDone.stderr);

        // 4. Settled text output with failed turn displays turn error code and sanitized single-line message.
        const settledText = await runSourceCliCommand({
          args: [
            "wait",
            doneInv.turn.turnId,
            failInv.turn.turnId,
            gatedInv.turn.turnId,
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(settledText.exitCode, 0, settledText.stderr);
        assert.match(settledText.stdout, /satisfied=true/);
        assert.match(settledText.stdout, /timedOut=false/);
        assert.equal(settledText.stdout.includes("PendingTurns:"), false);
        assert.ok(
          settledText.stdout.includes(
            `${failInv.turn.turnId} (${failInv.session.sessionId}): failed`,
          ),
        );
        assert.ok(
          settledText.stdout.includes("boom in wait text"),
          `Expected sanitized turn error message in:\n${settledText.stdout}`,
        );
        assert.ok(
          settledText.stdout.includes(waitedFail.turns[0]!.error!.code),
          `Expected turn error code in:\n${settledText.stdout}`,
        );

        for (const sid of [
          doneInv.session.sessionId,
          failInv.session.sessionId,
          gatedInv.session.sessionId,
        ]) {
          await sdk.closeSession({ sessionId: sid });
        }
      });
    },
  );
});
