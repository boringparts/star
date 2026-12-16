import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function installCli(root: string, bin: "star" | "star-hub") {
  const packageName = `@boringparts/${bin}`;
  const installDir = path.join(root, bin);
  const home = path.join(root, `home-${bin}`);
  await mkdir(installDir);
  await mkdir(home);
  await writeFile(path.join(installDir, "package.json"), '{"private":true}\n');

  const filename = `${bin}.tgz`;
  const tarball = path.join(root, filename);
  await exec("pnpm", ["--filter", packageName, "pack", "--out", tarball], {
    timeout: 60_000,
  });
  await exec(
    "npm",
    [
      "install",
      "--no-save",
      "--no-package-lock",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts=false",
      tarball,
    ],
    {
      cwd: installDir,
      env: {
        ...process.env,
        HOME: home,
        npm_config_cache: path.join(home, "cache"),
        // Bound single stalled registry sockets below the child timeout so npm retries recover cleanly.
        npm_config_fetch_timeout: "45000",
      },
      timeout: 240_000,
    },
  );

  const modules = path.join(installDir, "node_modules");
  const installed = path.join(modules, packageName);
  const binPath = path.join(modules, ".bin", bin);
  assert.equal((await lstat(installed)).isSymbolicLink(), false);
  assert.equal(
    await realpath(binPath),
    await realpath(path.join(installed, "dist", "cli.js")),
  );
  assert.equal(existsSync(path.join(modules, "@star")), false);
  const sibling = bin === "star" ? "star-hub" : "star";
  assert.equal(existsSync(path.join(modules, "@boringparts", sibling)), false);
  const manifest = JSON.parse(
    await readFile(path.join(installed, "package.json"), "utf8"),
  ) as {
    name: string;
    version: string;
  };
  assert.equal(manifest.name, packageName);
  const installedCliContract = JSON.parse(
    await readFile(
      path.join(modules, "@boringparts", "cli-contract", "package.json"),
      "utf8",
    ),
  ) as { readonly version?: string };
  assert.equal(
    installedCliContract.version,
    "0.8.0",
    `Expected ${packageName} to resolve @boringparts/cli-contract@0.8.0, got ${String(installedCliContract.version)}`,
  );
  return {
    installDir,
    binPath,
    artifact: {
      packageName,
      filename,
      version: manifest.version,
      sha256: createHash("sha256")
        .update(await readFile(tarball))
        .digest("hex"),
    },
  };
}

export type InstalledClis = Awaited<ReturnType<typeof installCliPackages>>;

export async function installCliPackages(prefix = "star-clis-") {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const cleanup = () => rm(root, { recursive: true, force: true });
  try {
    const star = await installCli(root, "star");
    const starHub = await installCli(root, "star-hub");
    return { star, starHub, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
