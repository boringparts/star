import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { z } from "zod";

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
  "installs single packed star-hub tarball in an empty consumer directory under Node 24.0.0 and runs Hub query and export journeys",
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

    const tempRoot = mkdtempSync(path.join(tmpdir(), "star-hub-dist-test-"));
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
      assert.deepStrictEqual(passed, ["packed:hub-queries-and-export:passed"]);

      // Packed binary contract & help alignment checks in isolated consumer environment.
      const packedRootHelp = runExec(packedBin, ["--help"], consumerDir);
      assert.match(packedRootHelp, /\nNotes\n/u);
      assert.match(packedRootHelp, /STAR_HUB_URL/u);
      assert.match(packedRootHelp, /STAR_HUB_READ_TOKEN/u);
      assert.match(packedRootHelp, /STAR_MANAGED/u);
      assert.match(packedRootHelp, /local_only/u);

      const packedSessionsHelp = runExec(
        packedBin,
        ["sessions", "--help"],
        consumerDir,
      );
      assert.match(packedSessionsHelp, /--cursor <nextCursor>/u);
      assert.match(packedSessionsHelp, /1000/u);
      assert.match(packedSessionsHelp, /\nExamples\n/u);

      const packedSessionHelp = runExec(
        packedBin,
        ["session", "--help"],
        consumerDir,
      );
      assert.match(packedSessionHelp, /--cursor <seq>/u);
      assert.match(packedSessionHelp, /nextTranscriptCursor/u);
      assert.match(packedSessionHelp, /omitting --limit returns all/iu);

      const packedExportHelp = runExec(
        packedBin,
        ["export", "--help"],
        consumerDir,
      );
      assert.match(packedExportHelp, /\[--strict\] \(default: false\)/u);
      assert.match(packedExportHelp, /observedAt/u);
      assert.match(packedExportHelp, /recordsCount: 0/u);
      assert.match(packedExportHelp, /\nExamples\n/u);

      const packedExportInputRaw: unknown = JSON.parse(
        runExec(packedBin, ["export", "--schema=input"], consumerDir),
      );
      const packedExportInput = z
        .object({
          fields: z.array(
            z.object({
              key: z.string(),
              default: z.unknown().optional(),
            }),
          ),
        })
        .parse(packedExportInputRaw);
      assert.equal(
        packedExportInput.fields.find((f) => f.key === "strict")?.default,
        false,
      );

      const packedExportSummaryRaw: unknown = JSON.parse(
        runExec(packedBin, ["export", "--schema"], consumerDir),
      );
      const packedExportSummary = z
        .object({ examples: z.array(z.unknown()) })
        .parse(packedExportSummaryRaw);
      assert.ok(packedExportSummary.examples.length >= 1);

      // Artifact-level STAR_MANAGED=1 guard on packed `star-hub`: zero network hits, zero file writes.
      let managedHttpHits = 0;
      const trapServer = http.createServer((_req, res) => {
        managedHttpHits += 1;
        res.writeHead(500);
        res.end();
      });
      await new Promise<void>((resolve) =>
        trapServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = trapServer.address();
        assert.ok(addr !== null && typeof addr !== "string");
        const trapUrl = `http://127.0.0.1:${String(addr.port)}`;
        const untouchedExportDir = path.join(consumerDir, "never-hub-export");
        for (const args of [
          ["--help"],
          ["--version"],
          ["--schema"],
          ["nodes"],
          ["export", "--out", untouchedExportDir],
        ]) {
          const managedRes = spawnSync(packedBin, args, {
            cwd: consumerDir,
            encoding: "utf8",
            env: {
              ...process.env,
              STAR_MANAGED: "1",
              STAR_HUB_URL: trapUrl,
              STAR_HUB_READ_TOKEN: "tok_packed_managed",
            },
          });
          assert.equal(
            managedRes.status,
            1,
            `Expected packed star-hub STAR_MANAGED=1 exit 1 for ${args.join(" ")}`,
          );
          assert.equal(managedRes.stdout, "");
          const errBody = JSON.parse(managedRes.stderr) as {
            readonly variant: string;
            readonly data: { readonly code: string };
          };
          assert.equal(errBody.variant, "managedForbidden");
          assert.equal(errBody.data.code, "MANAGED_RECURSION_FORBIDDEN");
        }
        assert.equal(managedHttpHits, 0);
        assert.equal(existsSync(untouchedExportDir), false);
      } finally {
        await new Promise<void>((resolve) => trapServer.close(() => resolve()));
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
