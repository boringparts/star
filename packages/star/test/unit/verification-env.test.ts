import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import {
  ALL_VERIFICATION_HARNESSES,
  buildIsolatedVerificationPath,
  formatVerificationEnvSetupHint,
  resolveVerificationHarnessDir,
  VERIFICATION_HARNESS_DIR_ENV,
  resolveHarnessVersion,
  resolveHarnessVersionResult,
  verifyIsolatedHarness,
} from "@star/tooling-config/verification-env";

function writeExecutableScript(
  dir: string,
  name: string,
  scriptBody: string,
): string {
  mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/bin/sh\n${scriptBody}\n`, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(path.join(os.tmpdir(), "star-verify-env-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void describe("isolated verification harness environment helpers", () => {
  void it("resolves default isolated dir without reading NPM_CONFIG_PREFIX or XDG_CACHE_HOME", () => {
    const resolved = resolveVerificationHarnessDir({
      NPM_CONFIG_PREFIX: "/should/be/ignored",
      npm_config_prefix: "/also/ignored",
      XDG_CACHE_HOME: "/xdg/should/be/ignored",
    });

    const expectedDefault =
      process.platform === "win32"
        ? path.join(
            os.homedir(),
            "AppData",
            "Local",
            "star",
            "verification-harnesses",
          )
        : path.join(os.homedir(), ".cache", "star", "verification-harnesses");
    assert.equal(resolved, expectedDefault);
    assert.match(
      formatVerificationEnvSetupHint({ NPM_CONFIG_PREFIX: "/ignored" }),
      /pnpm run setup:verification-env/u,
    );
  });

  void it("honors STAR_VERIFICATION_HARNESS_DIR override and includes it in setup hints", () => {
    withTempDir((dir) => {
      const relativeOverride = path.relative(process.cwd(), dir);
      const resolved = resolveVerificationHarnessDir({
        [VERIFICATION_HARNESS_DIR_ENV]: relativeOverride,
        NPM_CONFIG_PREFIX: "/should/be/ignored",
      });
      assert.equal(resolved, path.resolve(relativeOverride));

      const hint = formatVerificationEnvSetupHint({
        [VERIFICATION_HARNESS_DIR_ENV]: relativeOverride,
      });
      assert.ok(hint.includes(VERIFICATION_HARNESS_DIR_ENV));
      assert.ok(hint.includes(path.resolve(relativeOverride)));
      assert.ok(hint.includes("pnpm run setup:verification-env"));
    });
  });

  void it("fails hard for missing, mismatched, and non-starting binaries even when PATH has an exact pinned fake", () => {
    withTempDir((rootDir) => {
      const isolatedDir = path.join(rootDir, "isolated");
      const isolatedBin = path.join(
        isolatedDir,
        "codex",
        pinnedHarnessVersions.codex.version,
        "bin",
      );
      const dailyPathDir = path.join(rootDir, "daily-bin");
      mkdirSync(isolatedBin, { recursive: true });

      const codexVersion = pinnedHarnessVersions.codex.version;
      writeExecutableScript(
        dailyPathDir,
        "codex",
        `echo 'codex-cli ${codexVersion}'`,
      );
      writeExecutableScript(
        dailyPathDir,
        "opencode",
        `echo 'opencode v${pinnedHarnessVersions.opencode.version}'`,
      );
      writeExecutableScript(
        dailyPathDir,
        "mcode",
        `echo '${pinnedHarnessVersions.mcode.version}'`,
      );
      writeExecutableScript(
        dailyPathDir,
        "agy",
        `echo '${pinnedHarnessVersions.agy.version}'`,
      );

      const env = {
        [VERIFICATION_HARNESS_DIR_ENV]: isolatedDir,
        PATH: dailyPathDir,
      };

      // 1. Missing binary in isolated directory must NOT fall back to PATH.
      assert.throws(
        () => verifyIsolatedHarness("codex", env),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /codex/u);
          assert.match(
            error.message,
            new RegExp(codexVersion.replaceAll(".", "\\."), "u"),
          );
          assert.match(error.message, /missing/u);
          assert.ok(error.message.includes(isolatedBin));
          assert.match(error.message, /setup:verification-env/u);
          return true;
        },
      );

      // 2. Version mismatch must report harness, expected version, actual output, path, and setup hint.
      writeExecutableScript(isolatedBin, "codex", "echo 'codex-cli 0.0.1'");
      assert.throws(
        () => verifyIsolatedHarness("codex", env),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /codex/u);
          assert.match(error.message, /version mismatch/u);
          assert.ok(error.message.includes(codexVersion));
          assert.match(error.message, /codex-cli 0\.0\.1/u);
          assert.ok(error.message.includes(path.join(isolatedBin, "codex")));
          assert.match(error.message, /setup:verification-env/u);
          return true;
        },
      );

      // 3. Startup failure / non-zero exit must report harness, path, stderr detail, and setup hint.
      writeExecutableScript(
        isolatedBin,
        "codex",
        "echo 'boom: missing lib' >&2\nexit 127",
      );
      assert.throws(
        () => verifyIsolatedHarness("codex", env),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /codex/u);
          assert.match(error.message, /failed to start/u);
          assert.match(error.message, /boom: missing lib/u);
          assert.ok(error.message.includes(path.join(isolatedBin, "codex")));
          assert.match(error.message, /setup:verification-env/u);
          return true;
        },
      );
    });
  });

  void it("verifies all four pinned harnesses from the isolated dir and builds non-fallback PATHs", () => {
    withTempDir((rootDir) => {
      const isolatedDir = path.join(rootDir, "isolated");
      const isolatedBin = (h: keyof typeof pinnedHarnessVersions) =>
        path.join(isolatedDir, h, pinnedHarnessVersions[h].version, "bin");
      const dailyBin = path.join(rootDir, "daily-bin");
      const scratchRoot = path.join(rootDir, "scratch");
      mkdirSync(scratchRoot, { recursive: true });

      writeExecutableScript(
        isolatedBin("codex"),
        "codex",
        `echo 'codex-cli ${pinnedHarnessVersions.codex.version}'`,
      );
      writeExecutableScript(
        isolatedBin("opencode"),
        "opencode",
        `echo 'opencode v${pinnedHarnessVersions.opencode.version}'`,
      );
      writeExecutableScript(
        isolatedBin("mcode"),
        "mcode",
        `echo '${pinnedHarnessVersions.mcode.version}'`,
      );
      writeExecutableScript(
        isolatedBin("agy"),
        "agy",
        `echo '${pinnedHarnessVersions.agy.version}'`,
      );

      // Place daily binaries + an unrelated system tool in dailyBin.
      for (const h of ALL_VERIFICATION_HARNESSES) {
        writeExecutableScript(dailyBin, h, "echo 'daily 99.99.99'");
      }
      writeExecutableScript(dailyBin, "helper-tool", "echo 'ok'");

      const env = {
        [VERIFICATION_HARNESS_DIR_ENV]: isolatedDir,
        PATH: dailyBin,
      };

      for (const h of ALL_VERIFICATION_HARNESSES) {
        const verified = verifyIsolatedHarness(h, env);
        assert.equal(verified.executable, path.join(isolatedBin(h), h));
        assert.equal(verified.version, pinnedHarnessVersions[h].version);
        assert.equal(verified.binDir, isolatedBin(h));
      }

      // Full allow-list puts isolatedBin first and strips daily harnesses while keeping helper-tool.
      const fullPath = buildIsolatedVerificationPath({
        env,
        verified: ALL_VERIFICATION_HARNESSES.map((h) =>
          verifyIsolatedHarness(h, env),
        ),
        scratchRoot,
      });
      const fullEntries = fullPath.split(path.delimiter);

      assert.equal(fullEntries.includes(dailyBin), false);
      assert.ok(
        fullEntries.some((dir) => existsSync(path.join(dir, "helper-tool"))),
      );
      for (const h of ALL_VERIFICATION_HARNESSES) {
        const matches = fullEntries
          .map((dir) => path.join(dir, h))
          .filter((candidate) => existsSync(candidate));
        assert.deepEqual(
          matches.map((name) => realpathSync(name)),
          [path.join(isolatedBin(h), h)],
        );
      }

      // Single-harness allow-list exposes only codex from isolatedBin and strips all daily harnesses.
      const codexOnlyPath = buildIsolatedVerificationPath({
        env,
        verified: [verifyIsolatedHarness("codex", env)],
        scratchRoot: path.join(rootDir, "scratch-codex"),
      });
      const codexEntries = codexOnlyPath.split(path.delimiter);
      assert.equal(codexEntries.includes(dailyBin), false);
      assert.ok(
        codexEntries.some((dir) => existsSync(path.join(dir, "helper-tool"))),
      );
      const codexMatches = codexEntries
        .map((dir) => path.join(dir, "codex"))
        .filter((candidate) => existsSync(candidate));
      assert.equal(codexMatches.length, 1);
      assert.equal(
        realpathSync(codexMatches[0]!),
        realpathSync(path.join(isolatedBin("codex"), "codex")),
      );
      for (const excluded of ["opencode", "mcode", "agy"] as const) {
        assert.equal(
          codexEntries.some((dir) => existsSync(path.join(dir, excluded))),
          false,
          `Expected '${excluded}' to be excluded from codex-only isolated PATH`,
        );
      }
    });
  });

  void it("resolves symlink targets to absolute paths when mirroring relative PATH entries", () => {
    withTempDir((rootDir) => {
      const relativeBin = path.join(rootDir, "relative-bin");
      const scratchRoot = path.join(rootDir, "scratch");
      mkdirSync(scratchRoot, { recursive: true });

      writeExecutableScript(relativeBin, "codex", "echo 'daily 99.99.99'");
      writeExecutableScript(relativeBin, "neighbor-tool", "echo 'neighbor-ok'");

      const relativeEntry = path.relative(process.cwd(), relativeBin);
      assert.equal(path.isAbsolute(relativeEntry), false);

      const isolatedPath = buildIsolatedVerificationPath({
        env: { PATH: relativeEntry },
        verified: [],
        scratchRoot,
      });
      const entries = isolatedPath
        .split(path.delimiter)
        .filter((entry) => entry.length > 0);
      assert.equal(entries.length, 1);
      const mirrorDir = entries[0]!;
      assert.notEqual(mirrorDir, relativeEntry);
      assert.equal(existsSync(path.join(mirrorDir, "codex")), false);

      const mirroredTool = path.join(mirrorDir, "neighbor-tool");
      assert.equal(lstatSync(mirroredTool).isSymbolicLink(), true);
      assert.equal(
        readlinkSync(mirroredTool),
        path.resolve(relativeEntry, "neighbor-tool"),
      );
      assert.equal(
        execFileSync(mirroredTool, [], {
          cwd: scratchRoot,
          encoding: "utf8",
        }),
        "neighbor-ok\n",
      );
    });
  });
});

void describe("stable harness selection", () => {
  void it("accepts a new major from the package's latest tag and leaves exact versions offline", async (t) => {
    const request = t.mock.method(globalThis, "fetch", (source: string) => {
      assert.equal(source, "https://registry.npmjs.org/@opencode/cli/latest");
      return Response.json({ name: "@opencode/cli", version: "4.0.0" });
    });
    assert.equal(
      (await resolveHarnessVersion("opencode", "latest")).version,
      "4.0.0",
    );
    assert.equal(
      (await resolveHarnessVersion("opencode", "2.7.0")).version,
      "2.7.0",
    );
    assert.equal(
      (await resolveHarnessVersion("opencode", "pinned")).version,
      pinnedHarnessVersions.opencode.version,
    );
    await assert.rejects(resolveHarnessVersion("opencode", "../2.7.0"));
    assert.equal(request.mock.callCount(), 1);
  });
  void it("keeps the official source and failure for unavailable or invalid stable metadata", async (t) => {
    t.mock.method(globalThis, "fetch", (source: string) => {
      if (source.includes("openai")) throw new Error("unreachable");
      if (source.includes("minimax"))
        return Response.json({
          name: "@minimax-ai/code",
          version: "1.0.0-rc.1",
        });
      if (source.includes("opencode"))
        return Response.json({ name: "another", version: "2.0.0" });
      return Response.json({
        version: "1.6.6",
        url: "https://invalid.example/a",
        sha512: "a".repeat(128),
      });
    });
    for (const harness of ALL_VERIFICATION_HARNESSES) {
      const result = await resolveHarnessVersionResult(harness, "latest");
      assert.ok("error" in result && result.error.length > 0);
      assert.ok(Number.isFinite(Date.parse(result.queriedAt)));
      assert.match(result.source, /^https:/u);
    }
  });
  void it("probes two versions side by side and only exposes the selected executable", () => {
    withTempDir((root) => {
      const env = { [VERIFICATION_HARNESS_DIR_ENV]: root };
      for (const version of [pinnedHarnessVersions.opencode.version, "2.7.0"]) {
        writeExecutableScript(
          path.join(root, "opencode", version, "bin"),
          "opencode",
          "echo " + version,
        );
      }
      const isolated = buildIsolatedVerificationPath({
        env,
        scratchRoot: path.join(root, "scratch"),
        verified: [
          verifyIsolatedHarness("opencode", env, { version: "2.7.0" }),
        ],
      });
      assert.equal(
        execFileSync("opencode", ["--version"], {
          env: { PATH: isolated },
          encoding: "utf8",
        }).trim(),
        "2.7.0",
      );
      assert.equal(
        verifyIsolatedHarness("opencode", env).version,
        pinnedHarnessVersions.opencode.version,
      );
      assert.throws(
        () => verifyIsolatedHarness("opencode", env, { version: "3.0.0" }),
        /missing/u,
      );
    });
  });
});

void describe("test:harnesses", () => {
  void it("keeps partial results, validates probes and only reuses matching versions", () => {
    withTempDir((root) => {
      const manifest = path.join(root, "input.json");
      const tests = path.join(root, "test/harnesses");
      mkdirSync(tests, { recursive: true });
      const versions: Record<string, string> = {
        opencode: "9.0.0",
        mcode: "2.1.0",
        codex: pinnedHarnessVersions.codex.version,
      };
      const entries = ALL_VERIFICATION_HARNESSES.map((harness) => ({
        harness,
        queriedAt: new Date().toISOString(),
        source: "https://example.test",
        ...(harness === "agy"
          ? { error: "upstream offline" }
          : { version: versions[harness] }),
      }));
      writeFileSync(manifest, JSON.stringify(entries));
      for (const name of ["codex", "mcode", "opencode"]) {
        const version = versions[name]!;
        writeExecutableScript(
          path.join(root, name, version, "bin"),
          name,
          "echo '" +
            (name === "mcode"
              ? "2.0.0"
              : name === "codex"
                ? "codex-cli " + version
                : version) +
            "'",
        );
        writeFileSync(
          path.join(tests, name + "-adapter.test.ts"),
          'throw Error("incompatible protocol");',
        );
      }
      writeFileSync(path.join(tests, "isolated-interruption.test.ts"), "");
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        [VERIFICATION_HARNESS_DIR_ENV]: root,
      };
      delete env.NODE_TEST_CONTEXT;
      env.GITHUB_SHA = "abc123";
      env.GITHUB_RUN_ID = "901";
      const run = (evidence: string) =>
        spawnSync(
          process.execPath,
          [
            path.resolve("scripts/test-harnesses.ts"),
            "--manifest",
            manifest,
            "--reuse-pinned",
          ],
          {
            cwd: root,
            env: { ...env, STAR_VERIFIED_BASELINE: evidence },
            encoding: "utf8",
          },
        );
      for (const evidence of ["", "902:abc123", "901:def456"]) {
        const invalid = run(evidence);
        assert.notEqual(invalid.status, 0);
        assert.match(invalid.stderr, /baseline evidence/u);
      }
      const valid = run("901:abc123");
      assert.equal(valid.status, 1, valid.stderr);
      const { results } = JSON.parse(
        readFileSync(
          path.join(root, "test-results/harness-report.json"),
          "utf8",
        ),
      );
      assert.deepEqual(
        results.map((item: { status: string }) => item.status),
        ["PASS", "FAIL", "UNVERIFIED", "UNVERIFIED"],
      );
      assert.equal(results[0].reused, true);
      assert.match(results[1].error, /incompatible protocol/u);
      assert.equal(results[2].actualVersion, "2.0.0");
      assert.match(results[3].error, /offline/u);
    });
  });
});
