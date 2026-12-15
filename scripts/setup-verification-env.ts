import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";

const { codex, opencode, mcode, agy } = pinnedHarnessVersions;
const prefix = process.env.NPM_CONFIG_PREFIX;
assert.ok(
  prefix,
  "Set NPM_CONFIG_PREFIX to an isolated installation directory.",
);
const bin = path.join(prefix, "bin");
await mkdir(bin, { recursive: true });
const node = await realpath(process.execPath);
execFileSync(
  "npm",
  [
    "install",
    "-g",
    "--ignore-scripts=false",
    ...[codex, opencode, mcode].map(
      (pkg) => `${pkg.npmPackage}@${pkg.version}`,
    ),
  ],
  {
    env: { ...process.env, PATH: `${path.dirname(node)}:${process.env.PATH}` },
    stdio: "inherit",
    timeout: 300_000,
  },
);

// mcode loads a native SQLite addon. Its runtime must match the Node ABI used by npm install.
const launcher = path.join(bin, "mcode");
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
execFileSync("sha512sum", ["--check"], {
  input: `${agy.linuxAmd64Sha512}  ${archive}\n`,
});
execFileSync("tar", ["-xzf", archive, "-C", bin, agy.archiveBinaryName]);
await unlink(archive);
const agyBinary = path.join(bin, agy.archiveBinaryName);
await chmod(agyBinary, 0o755);
await rename(agyBinary, path.join(bin, "agy"));

for (const [name, version] of Object.entries({
  codex: `codex-cli ${codex.version}`,
  opencode: `opencode v${opencode.version}`,
  mcode: mcode.version,
  agy: agy.version,
})) {
  const installed = execFileSync(path.join(bin, name), ["--version"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(
    installed.trim(),
    version,
    `Unexpected ${name} version: ${installed.trim()} (expected ${version})`,
  );
}
