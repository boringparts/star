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
import { describe, it } from "node:test";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import { buildIsolatedVerificationPath } from "@star/tooling-config/verification-env";

import {
  createAgyAdapter,
  createMcodeAdapter,
} from "../../src/adapters/acp-adapter.ts";
import { parseAcpInitializeResult } from "../../src/adapters/acp-protocol.ts";
import { buildManagedHarnessEnv } from "../../src/adapters/env.ts";
import {
  JsonRpcStdioClient,
  StdioWorkerPool,
} from "../../src/adapters/jsonrpc-stdio.ts";
import {
  assertPinnedAgyBinary,
  assertPinnedMcodeBinary,
  withIsolatedAgyUnauthTestEnv,
} from "../support/acp-test-env.ts";
import { testResultsRoot } from "../support/codex-test-env.ts";

void describe("Real ACP handshake and version checks for mcode and unauthenticated agy", () => {
  void it(
    "verifies pinned agy initialize capabilities and clean unauthenticated auth_failed status without --cloud_code_endpoint",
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
          const init = parseAcpInitializeResult(rawInit);
          assert.equal(init.protocolVersion, 1);
          assert.equal(init.harnessVersion, pinnedHarnessVersions.agy.version);
          assert.equal(init.capabilities.supportsLoadSession, true);
          assert.equal(init.capabilities.supportsResume, true);
          assert.equal(init.capabilities.supportsClose, true);
          assert.equal(init.capabilities.supportsList, true);
          assert.equal(init.capabilities.supportsFork, true);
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
          assert.equal(probe.health.version, pinnedHarnessVersions.agy.version);
          assert.deepEqual(probe.models, []);
        } finally {
          await adapter.shutdown();
        }
      });
    },
  );

  void it(
    "verifies pinned mcode initialize capabilities and clean unauthenticated auth_failed status",
    { timeout: 30_000 },
    async () => {
      const mcode = await assertPinnedMcodeBinary();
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
          allowedHarnesses: new Set(["mcode"]),
          scratchRoot: rootDir,
        }),
        HOME: homeDir,
        MINIMAX_DATA_DIR: dataDir,
      };
      const client = new JsonRpcStdioClient({
        command: mcode.path,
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
        const init = parseAcpInitializeResult(rawInit);
        assert.equal(init.protocolVersion, 1);
        assert.equal(init.harnessVersion, pinnedHarnessVersions.mcode.version);
        assert.equal(init.capabilities.supportsLoadSession, true);
        assert.equal(init.capabilities.supportsResume, true);
        assert.equal(init.capabilities.supportsClose, true);
        assert.equal(init.capabilities.supportsList, true);
        assert.equal(init.capabilities.supportsFork, true);

        const pool = new StdioWorkerPool();
        const adapter = createMcodeAdapter({
          pool,
          daemonEnv: env,
        });
        try {
          const probe = await adapter.probe(workDir);
          assert.equal(probe.health.status, "auth_failed");
          assert.equal(
            probe.health.version,
            pinnedHarnessVersions.mcode.version,
          );
        } finally {
          await adapter.shutdown();
        }
      } finally {
        await client.terminate();
        rmSync(rootDir, { recursive: true, force: true });
      }
    },
  );

  void it(
    "fails hard when pinned agy/mcode binary is missing or mismatches expected version (never skips)",
    { timeout: 15_000 },
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "acp-pin-mismatch-"));
      try {
        await assert.rejects(
          () => assertPinnedAgyBinary(dir),
          /Isolated verification harness 'agy'.*missing.*setup:verification-env/u,
        );
        await assert.rejects(
          () => assertPinnedMcodeBinary(dir),
          /Isolated verification harness 'mcode'.*missing.*setup:verification-env/u,
        );

        const fakeAgy = path.join(dir, "agy");
        writeFileSync(fakeAgy, "#!/bin/sh\necho 0.0.1\n", "utf8");
        chmodSync(fakeAgy, 0o755);
        await assert.rejects(
          () => assertPinnedAgyBinary(dir),
          /Isolated verification harness 'agy' version mismatch.*setup:verification-env/u,
        );

        const fakeMcode = path.join(dir, "mcode");
        writeFileSync(fakeMcode, "#!/bin/sh\necho 0.0.1\n", "utf8");
        chmodSync(fakeMcode, 0o755);
        await assert.rejects(
          () => assertPinnedMcodeBinary(dir),
          /Isolated verification harness 'mcode' version mismatch.*setup:verification-env/u,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
