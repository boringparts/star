import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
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
  verifyAllIsolatedPinnedHarnesses,
  verifyIsolatedPinnedHarness,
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
      const isolatedBin = path.join(isolatedDir, "bin");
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
        () => verifyIsolatedPinnedHarness("codex", env),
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
        () => verifyIsolatedPinnedHarness("codex", env),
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
        () => verifyIsolatedPinnedHarness("codex", env),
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
      const isolatedBin = path.join(isolatedDir, "bin");
      const dailyBin = path.join(rootDir, "daily-bin");
      const scratchRoot = path.join(rootDir, "scratch");
      mkdirSync(scratchRoot, { recursive: true });

      writeExecutableScript(
        isolatedBin,
        "codex",
        `echo 'codex-cli ${pinnedHarnessVersions.codex.version}'`,
      );
      writeExecutableScript(
        isolatedBin,
        "opencode",
        `echo 'opencode v${pinnedHarnessVersions.opencode.version}'`,
      );
      writeExecutableScript(
        isolatedBin,
        "mcode",
        `echo '${pinnedHarnessVersions.mcode.version}'`,
      );
      writeExecutableScript(
        isolatedBin,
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

      const verified = verifyAllIsolatedPinnedHarnesses(env);
      for (const h of ALL_VERIFICATION_HARNESSES) {
        assert.equal(verified[h].executable, path.join(isolatedBin, h));
        assert.equal(verified[h].version, pinnedHarnessVersions[h].version);
        assert.equal(verified[h].binDir, isolatedBin);
      }

      // Full allow-list puts isolatedBin first and strips daily harnesses while keeping helper-tool.
      const fullPath = buildIsolatedVerificationPath({
        env,
        allowedHarnesses: new Set(ALL_VERIFICATION_HARNESSES),
        scratchRoot,
      });
      const fullEntries = fullPath.split(path.delimiter);
      assert.equal(fullEntries[0], isolatedBin);
      assert.equal(fullEntries.includes(dailyBin), false);
      assert.ok(
        fullEntries.some((dir) => existsSync(path.join(dir, "helper-tool"))),
      );
      for (const h of ALL_VERIFICATION_HARNESSES) {
        const matches = fullEntries
          .map((dir) => path.join(dir, h))
          .filter((candidate) => existsSync(candidate));
        assert.deepEqual(matches, [path.join(isolatedBin, h)]);
      }

      // Single-harness allow-list exposes only codex from isolatedBin and strips all daily harnesses.
      const codexOnlyPath = buildIsolatedVerificationPath({
        env,
        allowedHarnesses: new Set(["codex"]),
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
        realpathSync(path.join(isolatedBin, "codex")),
      );
      for (const excluded of ["opencode", "mcode", "agy"] as const) {
        assert.equal(
          codexEntries.some((dir) => existsSync(path.join(dir, excluded))),
          false,
          `Expected '${excluded}' to be excluded from codex-only isolated PATH`,
        );
      }

      // Missing required binary in isolated dir fails hard instead of falling back to PATH.
      const incompleteDir = path.join(rootDir, "incomplete");
      mkdirSync(path.join(incompleteDir, "bin"), { recursive: true });
      assert.throws(
        () =>
          buildIsolatedVerificationPath({
            env: {
              [VERIFICATION_HARNESS_DIR_ENV]: incompleteDir,
              PATH: dailyBin,
            },
            allowedHarnesses: new Set(["codex"]),
            scratchRoot: path.join(rootDir, "scratch-incomplete"),
          }),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(error.message, /codex/u);
          assert.match(error.message, /missing/u);
          assert.match(error.message, /setup:verification-env/u);
          return true;
        },
      );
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
        allowedHarnesses: new Set(),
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
