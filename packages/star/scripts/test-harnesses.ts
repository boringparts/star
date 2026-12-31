import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import {
  ALL_VERIFICATION_HARNESSES,
  assertStableVersion,
  HarnessVersionMismatch,
  parseHarnessSelection,
  resolveHarnessVersionResult,
  verifyIsolatedHarness,
  type HarnessVersionResult,
  type VerificationHarnessName,
} from "@star/tooling-config/verification-env";
import { z } from "zod";

const { selected, selection, manifest, reusePinned } =
  parseHarnessSelection("test");

function readManifest(file: string): HarnessVersionResult[] {
  const query = z.object({
    harness: z.enum(ALL_VERIFICATION_HARNESSES),
    source: z.string().min(1),
    queriedAt: z.iso.datetime(),
  });
  const entries = z
    .array(
      z.union([
        query.extend({
          error: z.string().min(1),
          version: z.string().optional(),
          actualVersion: z.string().optional(),
        }),
        query.extend({ version: z.string(), error: z.never().optional() }),
      ]),
    )
    .nonempty()
    .parse(JSON.parse(readFileSync(file, "utf8")));
  if (
    new Set(entries.map((entry) => entry.harness)).size !== entries.length ||
    (reusePinned && entries.length !== ALL_VERIFICATION_HARNESSES.length)
  )
    throw new Error("Duplicate or missing harness in version manifest");
  return entries.map((entry) => {
    if (entry.version !== undefined) assertStableVersion(entry.version);
    const { harness, source, queriedAt } = entry;
    if (entry.error !== undefined)
      return {
        harness,
        source,
        queriedAt,
        error: entry.error,
        ...(entry.version ? { version: entry.version } : {}),
        ...("actualVersion" in entry && entry.actualVersion
          ? { actualVersion: entry.actualVersion }
          : {}),
      };
    return { harness, source, queriedAt, version: entry.version };
  });
}

function contracts(harness: VerificationHarnessName) {
  return [
    ...(harness === "agy"
      ? []
      : [
          `test/harnesses/${harness}-*.test.ts`,
          "test/harnesses/isolated-interruption.test.ts",
        ]),
    ...(harness === "agy" || harness === "mcode"
      ? ["test/harnesses/acp-handshake.test.ts"]
      : []),
  ];
}

function verify(entry: HarnessVersionResult) {
  const { harness, source, queriedAt, version } = entry;
  const metadata = {
    harness,
    source,
    queriedAt,
    expectedVersion: version,
    ...(harness === "agy"
      ? {
          coverage:
            "Version, ACP handshake, required capabilities and unauthenticated auth_failed only. No logged-in dispatch or resume.",
        }
      : {}),
  };
  if ("error" in entry)
    return {
      ...metadata,
      status: "UNVERIFIED",
      stage: entry.version ? "setup" : "resolution",
      actualVersion: entry.actualVersion,
      error: entry.error,
    };

  let actualVersion: string;
  try {
    actualVersion = verifyIsolatedHarness(harness, process.env, {
      version: entry.version,
    }).version;
  } catch (error) {
    return {
      ...metadata,
      status: "UNVERIFIED",
      stage: "preflight",
      actualVersion:
        error instanceof HarnessVersionMismatch
          ? error.actualVersion
          : undefined,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const checks = contracts(harness);
  const result = { ...metadata, actualVersion, checks, stage: "contracts" };
  // Only the release job after check:full on this commit supplies --reuse-pinned.
  if (reusePinned && version === pinnedHarnessVersions[harness].version)
    return { ...result, status: "PASS", reused: true };
  const child = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      "--test",
      "--test-concurrency=3",
      "--test-timeout=180000",
      "--test-reporter=spec",
      ...checks,
    ],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        STAR_TEST_HARNESS: harness,
        STAR_TEST_HARNESS_VERSION: entry.version,
      },
    },
  );
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  if (child.error || child.signal)
    return {
      ...result,
      status: "UNVERIFIED",
      error:
        child.error?.message ?? `Test runner terminated by ${child.signal}`,
    };
  if (child.status !== 0)
    return {
      ...result,
      status: "FAIL",
      error:
        (child.stdout + child.stderr).trim().slice(-4096) ||
        `Harness contracts failed (exit ${child.status}).`,
    };
  return { ...result, status: "PASS" };
}

const entries = manifest
  ? readManifest(manifest)
  : await Promise.all(
      selected.map((harness) =>
        resolveHarnessVersionResult(harness, selection),
      ),
    );
const results = [];
mkdirSync("test-results", { recursive: true });
for (const entry of entries) {
  const result = verify(entry);
  results.push(result);
  process.stdout.write(`${JSON.stringify(result)}\n`);
  writeFileSync(
    "test-results/harness-report.json",
    JSON.stringify({ results }, null, 2) + "\n",
  );
  if (result.status !== "PASS") process.exitCode = 1;
}
