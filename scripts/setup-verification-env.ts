import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  mkdir,
  realpath,
  rename,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import {
  ALL_VERIFICATION_HARNESSES,
  resolveVerificationHarnessDir,
  VERIFICATION_HARNESS_DIR_ENV,
  verifyAllIsolatedPinnedHarnesses,
} from "@star/tooling-config/verification-env";

if (process.platform !== "linux" || process.arch !== "x64") {
  throw new Error(
    `setup:verification-env requires linux/x64 because packages/tooling-config/harness-versions.ts only configures a linux/x64 agy archive and SHA-512 checksum (detected ${process.platform}/${process.arch}).`,
  );
}

const { codex, opencode, mcode, agy } = pinnedHarnessVersions;
const prefix = resolveVerificationHarnessDir(process.env);
const bin = path.join(prefix, "bin");
await mkdir(bin, { recursive: true });

const node = await realpath(process.execPath);
const launcher = path.join(bin, "mcode");
// Remove any previous wrapper script so repeated installs can recreate npm's symlink cleanly.
await rm(launcher, { force: true });

execFileSync(
  "npm",
  [
    "install",
    "-g",
    "--prefix",
    prefix,
    "--ignore-scripts=false",
    ...[codex, opencode, mcode].map(
      (pkg) => `${pkg.npmPackage}@${pkg.version}`,
    ),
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

// mcode loads a native SQLite addon. Its runtime must match the Node ABI used by npm install.
const target = await realpath(launcher);
assert.notEqual(target, launcher);
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
await unlink(launcher);
await writeFile(
  launcher,
  `#!/bin/sh\nexec ${quote(node)} ${quote(target)} "$@"\n`,
  { mode: 0o755 },
);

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
    agy.linuxAmd64ArchiveUrl,
  ]);
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(archive)) {
    hash.update(chunk);
  }
  const actualSha512 = hash.digest("hex");
  const expectedSha512 = agy.linuxAmd64Sha512.toLowerCase();
  if (actualSha512 !== expectedSha512) {
    throw new Error(
      `SHA-512 checksum mismatch for agy archive '${archive}' (expected ${expectedSha512}, got ${actualSha512}).`,
    );
  }
  execFileSync("tar", ["-xzf", archive, "-C", bin, agy.archiveBinaryName]);
  const agyBinary = path.join(bin, agy.archiveBinaryName);
  await chmod(agyBinary, 0o755);
  await rename(agyBinary, path.join(bin, "agy"));
} finally {
  await rm(archive, { force: true });
}

const verified = verifyAllIsolatedPinnedHarnesses({
  ...process.env,
  [VERIFICATION_HARNESS_DIR_ENV]: prefix,
});
process.stdout.write(
  `Prepared isolated verification harnesses in '${prefix}' (${bin}):\n`,
);
for (const harness of ALL_VERIFICATION_HARNESSES) {
  const entry = verified[harness];
  process.stdout.write(
    `  - ${harness}: ${entry.version} (${entry.executable})\n`,
  );
}
