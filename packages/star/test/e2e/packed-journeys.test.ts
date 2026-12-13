import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runJourneys } from "./run-journeys.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

function runExec(
  command: string,
  args: readonly string[],
  cwd: string,
): string {
  return execFileSync(command, [...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function packToDir(pkgDir: string, packDir: string): string {
  const packStdout = runExec(
    "pnpm",
    ["pack", "--pack-destination", packDir],
    pkgDir,
  ).trim();
  const tarballPath = packStdout.split(/\r?\n/u).at(-1)!;
  assert.ok(existsSync(tarballPath), `Packed tarball missing: ${tarballPath}`);
  return tarballPath;
}

void test(
  "installs single packed star tarball in an empty consumer directory under Node 24.0.0 and completes session loop",
  { timeout: 180_000 },
  async () => {
    assert.equal(process.versions.node, "24.0.0");

    const sourceManifest = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as {
      readonly bin: Readonly<Record<string, string>>;
      readonly version?: string;
    };
    const identity = cliCommandIdentity(sourceManifest);

    const tempRoot = mkdtempSync(path.join(tmpdir(), "star-dist-test-"));
    try {
      const packDir = path.join(tempRoot, "packed");
      const unpackDir = path.join(tempRoot, "unpacked");
      const consumerDir = path.join(tempRoot, "consumer");
      mkdirSync(packDir, { recursive: true });
      mkdirSync(unpackDir, { recursive: true });
      mkdirSync(consumerDir, { recursive: true });

      const tarballPath = packToDir(packageRoot, packDir);

      const entries = runExec("tar", ["-tzf", tarballPath], tempRoot)
        .split(/\r?\n/u)
        .filter(Boolean);
      assert.ok(entries.includes("package/dist/cli.js"));
      assert.ok(entries.includes("package/dist/main.js"));
      assert.ok(entries.includes("package/dist/daemon/entry.js"));
      assert.ok(entries.includes("package/dist/_protocol/index.js"));
      assert.ok(entries.includes("package/package.json"));

      for (const entry of entries) {
        assert.equal(
          entry.startsWith("package/src/"),
          false,
          `Unexpected source entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.startsWith("package/test/"),
          false,
          `Unexpected test entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.includes("node_modules/"),
          false,
          `Unexpected node_modules entry in tarball: ${entry}`,
        );
      }

      runExec("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);
      const packedManifest = JSON.parse(
        readFileSync(path.join(unpackDir, "package/package.json"), "utf8"),
      ) as {
        readonly bin?: Readonly<Record<string, string>>;
        readonly engines?: { readonly node?: string };
        readonly dependencies?: Readonly<Record<string, string>>;
      };
      assert.deepStrictEqual(packedManifest.bin, {
        [identity.commandName]: "./dist/cli.js",
      });
      assert.deepStrictEqual(packedManifest.engines, { node: ">=24.0.0" });
      for (const depName of Object.keys(packedManifest.dependencies ?? {})) {
        assert.equal(
          depName.startsWith("@star/"),
          false,
          `Packed runtime dependencies must not contain workspace package ${depName}`,
        );
      }

      if (process.platform !== "win32") {
        const unpackedCliMode = statSync(
          path.join(unpackDir, "package/dist/cli.js"),
        ).mode;
        assert.notEqual(
          unpackedCliMode & 0o111,
          0,
          "dist/cli.js must be executable",
        );
      }

      writeFileSync(
        path.join(consumerDir, "package.json"),
        JSON.stringify({
          name: "isolated-cli-consumer",
          private: true,
          type: "module",
        }),
      );
      runExec(
        "npm",
        [
          "install",
          "--ignore-scripts=false",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          tarballPath,
        ],
        consumerDir,
      );

      const packedBin = path.join(
        consumerDir,
        "node_modules",
        ".bin",
        identity.commandName,
      );
      assert.ok(
        existsSync(packedBin),
        `Missing installed binary: ${packedBin}`,
      );
      if (process.platform !== "win32") {
        assert.notEqual(
          statSync(packedBin).mode & 0o111,
          0,
          "Installed CLI binary must preserve executable bit",
        );
      }

      const passed = await runJourneys({ mode: "packed", packedBin });
      assert.deepStrictEqual(passed, ["packed:session-loop:passed"]);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
