import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  parseHarnessManifest,
  resolveHarnessVersionResult,
  type HarnessVersion,
} from "@star/tooling-config/verification-env";

function checkedVersions(versions: unknown): HarnessVersion[] {
  return parseHarnessManifest(versions, true).map((entry) => {
    assert(
      !("error" in entry),
      `Unverified latest version of ${entry.harness}`,
    );
    return entry;
  });
}

function verifyLatest(reusePinned: boolean) {
  const directory = mkdtempSync(join(tmpdir(), "star-harnesses-"));
  const manifest = join(directory, "latest-harnesses.json");
  try {
    return runChecks(manifest, reusePinned);
  } finally {
    try {
      if (existsSync(manifest)) {
        mkdirSync("test-results", { recursive: true });
        copyFileSync(manifest, "test-results/latest-harnesses.json");
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
}

function runChecks(manifest: string, reusePinned: boolean) {
  const setup = spawnSync(
    "pnpm",
    [
      "run",
      "setup:verification-env",
      "--channel",
      "latest",
      "--manifest",
      manifest,
    ],
    { stdio: "inherit" },
  );
  const checks = spawnSync(
    "pnpm",
    [
      "exec",
      "turbo",
      "run",
      "test:harnesses",
      "--filter=@boringparts/star",
      "--",
      "--manifest",
      manifest,
      ...(reusePinned ? ["--reuse-pinned"] : []),
    ],
    { stdio: "inherit" },
  );
  if (setup.status !== 0 || checks.status !== 0) {
    throw (
      setup.error ??
      checks.error ??
      new Error("Latest harness acceptance did not pass")
    );
  }
  return checkedVersions(JSON.parse(readFileSync(manifest, "utf8")));
}

const [mode, packDir] = process.argv.slice(2);

if (mode === "daily") {
  verifyLatest(false);
} else if (mode === "pack") {
  assert(packDir && process.env.GITHUB_OUTPUT && process.env.GITHUB_SHA);
  const { version, plan } = JSON.parse(
    readFileSync(join(packDir, "publish-plan.json"), "utf8"),
  );
  assert(
    version === 1 &&
      Array.isArray(plan) &&
      plan.every(Array.isArray) &&
      plan
        .flat()
        .every(
          (item) =>
            (item?.kind === "publish" || item?.kind === "tag-only") &&
            typeof item.name === "string" &&
            item.name.length > 0,
        ),
    "Invalid Changesets pack plan",
  );
  const star = plan
    .flat()
    .some(
      (item) => item.kind === "publish" && item.name === "@boringparts/star",
    );
  const evidence = {
    sha: process.env.GITHUB_SHA,
    star,
    versions: star ? verifyLatest(true) : undefined,
  };
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `evidence=${JSON.stringify(evidence)}\n`,
  );
} else if (mode === "recheck") {
  const { GITHUB_OUTPUT, GITHUB_SHA, PACK_ARTIFACT_ID, RELEASE_EVIDENCE } =
    process.env;
  assert(
    GITHUB_OUTPUT && RELEASE_EVIDENCE && GITHUB_SHA,
    "Missing release evidence",
  );
  assert(
    PACK_ARTIFACT_ID && /^[1-9]\d*$/u.test(PACK_ARTIFACT_ID),
    "Missing packed artifact",
  );
  const evidence = JSON.parse(RELEASE_EVIDENCE);
  assert.equal(
    evidence.sha,
    GITHUB_SHA,
    "Release evidence is for another commit",
  );
  assert.equal(typeof evidence.star, "boolean");
  if (evidence.star) {
    const checked = checkedVersions(evidence.versions);
    const latest = await Promise.all(
      checked.map(({ harness }) =>
        resolveHarnessVersionResult(harness, "latest"),
      ),
    );
    process.stdout.write(`${JSON.stringify(latest, null, 2)}\n`);
    const issues: string[] = [];
    for (const [i, result] of latest.entries()) {
      const { harness, version } = checked[i]!;
      if ("error" in result) {
        issues.push(`${harness} UNVERIFIED (${result.error})`);
      } else if (result.version !== version) {
        issues.push(`${harness} changed from ${version} to ${result.version}`);
      }
    }
    if (issues.length > 0) {
      throw new Error(
        [
          ...issues,
          "Start a new release run to verify the latest versions.",
        ].join("\n"),
      );
    }
  }
  appendFileSync(GITHUB_OUTPUT, `artifact=${PACK_ARTIFACT_ID}\n`);
} else {
  throw new Error("Expected a compatibility check mode");
}
