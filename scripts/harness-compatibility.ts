import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

import {
  ALL_VERIFICATION_HARNESSES,
  assertStableVersion,
  resolveHarnessVersionResult,
  type HarnessVersion,
} from "@star/tooling-config/verification-env";

function checkedVersions(versions: unknown): HarnessVersion[] {
  assert(Array.isArray(versions), "Missing latest harness manifest");
  const results = ALL_VERIFICATION_HARNESSES.map((harness) => {
    const item = versions.find((entry) => entry?.harness === harness);
    assert(
      item &&
        !("error" in item) &&
        typeof item.source === "string" &&
        item.source.length > 0 &&
        typeof item.queriedAt === "string" &&
        Number.isFinite(Date.parse(item.queriedAt)),
      `Missing or unverified latest version of ${harness}`,
    );
    assertStableVersion(item.version);
    return {
      harness,
      version: item.version,
      source: item.source,
      queriedAt: item.queriedAt,
    };
  });
  assert.equal(versions.length, results.length, "Unexpected harness versions");
  return results;
}

function verifyLatest(reusePinned: boolean) {
  const directory = resolve("test-results");
  mkdirSync(directory, { recursive: true });
  const manifest = join(directory, "latest-harnesses.json");
  rmSync(manifest, { force: true });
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
