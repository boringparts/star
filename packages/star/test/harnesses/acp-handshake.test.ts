import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe } from "node:test";

import {
  expectedHarnessVersion,
  verifyIsolatedHarness,
  buildIsolatedVerificationPath,
} from "@star/tooling-config/verification-env";

import {
  createAgyAdapter,
  createMcodeAdapter,
} from "../../src/adapters/acp-adapter.ts";
import { buildManagedHarnessEnv } from "../../src/adapters/env.ts";
import {
  JsonRpcStdioClient,
  StdioWorkerPool,
} from "../../src/adapters/jsonrpc-stdio.ts";
import { withIsolatedAgyUnauthTestEnv } from "../support/acp-test-env.ts";
import { assertAcpInitializeCompatible } from "../support/adapter-compatibility-checks.ts";
import { testResultsRoot } from "../support/codex-test-env.ts";
import { testHarness } from "../support/test-harness.ts";

void describe("Real ACP handshake and version checks for mcode and unauthenticated agy", () => {
  testHarness(
    "agy",
    "verifies selected agy initialize capabilities and clean unauthenticated auth_failed status without --cloud_code_endpoint",
    { timeout: 30_000 },
    async () => {
      await withIsolatedAgyUnauthTestEnv(async (ctx) => {
        const spawnArgs = [
          "acp",
          "--dangerously-skip-permissions",
          "--disable-telemetry",
          "--app_data_dir",
          ctx.appDataDir,
          "--gemini_dir",
          ctx.geminiDir,
        ];
        assert.equal(spawnArgs.includes("--cloud_code_endpoint"), false);

        const client = new JsonRpcStdioClient({
          command: ctx.agyPath,
          args: spawnArgs,
          cwd: ctx.repoDir,
          env: buildManagedHarnessEnv(ctx.env),
        });
        try {
          const rawInit = await client.request(
            "initialize",
            {
              protocolVersion: 1,
              clientCapabilities: {},
              clientInfo: { name: "star-acp-probe", version: "1.0.0" },
            },
            15_000,
          );
          assertAcpInitializeCompatible(rawInit, expectedHarnessVersion("agy"));
        } finally {
          await client.terminate();
        }

        const pool = new StdioWorkerPool();
        const adapter = createAgyAdapter({
          pool,
          daemonEnv: ctx.env,
          appDataDir: ctx.appDataDir,
          geminiDir: ctx.geminiDir,
        });
        try {
          const probe = await adapter.probe(ctx.repoDir);
          assert.equal(probe.health.status, "auth_failed");
          assert.equal(probe.health.version, expectedHarnessVersion("agy"));
          assert.deepEqual(probe.models, []);
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  testHarness(
    "mcode",
    "verifies selected mcode initialize capabilities and clean unauthenticated auth_failed status",
    { timeout: 30_000 },
    async () => {
      const mcode = verifyIsolatedHarness("mcode");
      mkdirSync(testResultsRoot, { recursive: true });
      const rootDir = mkdtempSync(
        path.join(testResultsRoot, "mcode-handshake-"),
      );
      const homeDir = path.join(rootDir, "home");
      const dataDir = path.join(rootDir, "minimax-data");
      const workDir = path.join(rootDir, "work");
      mkdirSync(homeDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const env = {
        PATH: buildIsolatedVerificationPath({
          env: process.env,
          verified: [mcode],
          scratchRoot: rootDir,
        }),
        HOME: homeDir,
        MINIMAX_DATA_DIR: dataDir,
      };
      const client = new JsonRpcStdioClient({
        command: mcode.executable,
        args: ["acp"],
        cwd: workDir,
        env: buildManagedHarnessEnv(env),
      });

      try {
        const rawInit = await client.request(
          "initialize",
          {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "star-acp-probe", version: "1.0.0" },
          },
          15_000,
        );
        assertAcpInitializeCompatible(rawInit, expectedHarnessVersion("mcode"));

        const pool = new StdioWorkerPool();
        const adapter = createMcodeAdapter({
          pool,
          daemonEnv: env,
        });
        try {
          const probe = await adapter.probe(workDir);
          assert.equal(probe.health.status, "auth_failed");
          assert.equal(probe.health.version, expectedHarnessVersion("mcode"));
        } finally {
          await adapter.shutdown();
        }
      } finally {
        await client.terminate();
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );

  for (const harness of ["agy", "mcode"] as const) {
    testHarness(
      harness,
      `rejects missing or mismatched ${harness} installations`,
      {},
      () => {
        const binDirOverride = mkdtempSync(
          path.join(tmpdir(), "acp-mismatch-"),
        );
        try {
          const check = () =>
            verifyIsolatedHarness(harness, process.env, { binDirOverride });
          assert.throws(check, /missing.*setup:verification-env/u);
          const fake = path.join(binDirOverride, harness);
          writeFileSync(fake, "#!/bin/sh\necho 0.0.1\n", "utf8");
          chmodSync(fake, 0o755);
          assert.throws(check, /version mismatch.*setup:verification-env/u);
        } finally {
          rmSync(binDirOverride, { recursive: true, force: true });
        }
      },
    );
  }
});
