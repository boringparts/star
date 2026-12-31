import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import {
  HarnessVersionMismatch,
  parseHarnessSelection,
  resolveHarnessInstallDir,
  resolveHarnessVersion,
  resolveHarnessVersionResult,
  verifyIsolatedHarness,
  type HarnessVersion,
  type HarnessVersionResult,
} from "@star/tooling-config/verification-env";

async function installNpm(
  prefix: string,
  harness: "codex" | "opencode" | "mcode",
  version: string,
) {
  const node = await realpath(process.execPath);
  execFileSync(
    "npm",
    [
      "install",
      "-g",
      "--prefix",
      prefix,
      "--ignore-scripts=false",
      `${pinnedHarnessVersions[harness].npmPackage}@${version}`,
    ],
    {
      env: {
        ...process.env,
        NPM_CONFIG_PREFIX: prefix,
        npm_config_prefix: prefix,
        PATH: `${path.dirname(node)}${path.delimiter}${process.env.PATH ?? ""}`,
      },
      stdio: "inherit",
      timeout: 300_000,
    },
  );

  if (harness !== "mcode") return;
  const launcher = path.join(prefix, "bin", "mcode");
  // mcode loads a native SQLite addon. Its runtime must match the Node ABI used by npm install.
  const target = await realpath(launcher);
  assert.notEqual(target, launcher);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await unlink(launcher);
  await writeFile(
    launcher,
    `#!/bin/sh\nexec ${quote(node)} "$(dirname "$(readlink -f "$0")")"/${quote(path.relative(path.dirname(launcher), target))} "$@"\n`,
    { mode: 0o755 },
  );
}

async function installAgy(prefix: string, entry: HarnessVersion) {
  if (process.platform !== "linux" || process.arch !== "x64")
    throw new Error("agy verification requires linux/x64");
  const agy = entry.archiveUrl
    ? entry
    : await resolveHarnessVersion("agy", "latest");
  if (agy.version !== entry.version || !agy.archiveUrl || !agy.sha512)
    throw new Error(
      `No official linux/x64 archive and checksum available for agy ${entry.version}`,
    );
  const bin = path.join(prefix, "bin");
  await mkdir(bin, { recursive: true });
  const archive = path.join(prefix, "agy.tar.gz");
  try {
    execFileSync("curl", [
      "--fail",
      "--silent",
      "--show-error",
      "--location",
      "--retry",
      "2",
      "--max-time",
      "600",
      "--output",
      archive,
      agy.archiveUrl,
    ]);
    const hash = createHash("sha512");
    for await (const chunk of createReadStream(archive)) {
      hash.update(chunk);
    }
    const actualSha512 = hash.digest("hex");
    const expectedSha512 = agy.sha512.toLowerCase();
    if (actualSha512 !== expectedSha512) {
      throw new Error(
        `SHA-512 checksum mismatch for agy archive '${archive}' (expected ${expectedSha512}, got ${actualSha512}).`,
      );
    }
    execFileSync("tar", [
      "-xzf",
      archive,
      "-C",
      bin,
      pinnedHarnessVersions.agy.archiveBinaryName,
    ]);
    const agyBinary = path.join(
      bin,
      pinnedHarnessVersions.agy.archiveBinaryName,
    );
    await chmod(agyBinary, 0o755);
    await rename(agyBinary, path.join(bin, "agy"));
  } finally {
    await rm(archive, { force: true });
  }
}

async function prepare(
  entry: HarnessVersionResult,
): Promise<HarnessVersionResult> {
  if ("error" in entry) return entry;
  const { harness, version } = entry;
  const target = resolveHarnessInstallDir(harness, version);
  try {
    if (!existsSync(target)) {
      await mkdir(path.dirname(target), { recursive: true });
      const prefix = await mkdtemp(target + ".install-");
      try {
        if (harness === "agy") await installAgy(prefix, entry);
        else await installNpm(prefix, harness, version);
        verifyIsolatedHarness(harness, process.env, {
          version,
          binDirOverride: path.join(prefix, "bin"),
        });
        await rename(prefix, target);
      } finally {
        await rm(prefix, { recursive: true, force: true });
      }
    }
    const verified = verifyIsolatedHarness(harness, process.env, { version });
    process.stdout.write(
      `Prepared ${harness} ${version} at ${verified.executable}\n`,
    );
    return entry;
  } catch (error) {
    return {
      ...entry,
      error: error instanceof Error ? error.message : String(error),
      ...(error instanceof HarnessVersionMismatch && error.actualVersion
        ? { actualVersion: error.actualVersion }
        : {}),
    };
  }
}

const { selected, selection, manifest } = parseHarnessSelection("setup");
const entries = await Promise.all(
  selected.map((h) => resolveHarnessVersionResult(h, selection)),
);
const prepared = await Promise.all(entries.map(prepare));
if (manifest)
  await writeFile(manifest, JSON.stringify(prepared, null, 2) + "\n");
for (const result of prepared) {
  if ("error" in result) {
    process.stderr.write(
      `${result.harness} UNVERIFIED (${result.source}): ${result.error}\n`,
    );
    process.exitCode = 1;
  }
}
