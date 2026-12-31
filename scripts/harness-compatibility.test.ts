import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

const star = { kind: "publish", name: "@boringparts/star" };
const hub = { kind: "publish", name: "@boringparts/star-hub" };
const latest = ["codex", "opencode", "mcode", "agy"].map((harness) => ({
  harness,
  version: "1.0.0",
  source: "https://example.test/" + harness,
  queriedAt: "2026-12-31T00:00:00.000Z",
}));

function runner(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "star-release-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    GITHUB_SHA: "abc123",
    GITHUB_OUTPUT: join(cwd, "outputs"),
    MANIFEST: JSON.stringify(latest),
    PATH: cwd,
  };
  const upstream = join(cwd, "upstream.mjs");
  writeFileSync(
    upstream,
    `
globalThis.fetch = async (url) => {
  if (url.includes("linux_amd64")) {
    return Response.json({
      version: "1.0.0",
      url: "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.0.0-123/linux-x64/cli_linux_x64.tar.gz",
      sha512: "a".repeat(128),
    });
  }
  const name = new URL(url).pathname.slice(1, -7);
  if (name === process.env.UNAVAILABLE) return new Response("", { status: 503 });
  return Response.json({ name, version: name === process.env.UPDATED ? "2.0.0" : "1.0.0" });
};
`,
  );
  writeFileSync(
    join(cwd, "pnpm"),
    `#!/bin/sh
echo "$*"
if [ "$2" = setup:verification-env ]; then
  printf '%s' "$MANIFEST" > "$6" || exit 1
  exit "\${SETUP_STATUS:-0}"
fi
exit "\${TEST_STATUS:-0}"
`,
    { mode: 0o755 },
  );
  const run = (mode: string, ...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        upstream,
        join(import.meta.dirname, "harness-compatibility.ts"),
        mode,
        ...args,
      ],
      { cwd, env, encoding: "utf8" },
    );
  return {
    env,
    cwd,
    upstream,
    run,
    recheck(evidence: string, artifact = "347") {
      env.RELEASE_EVIDENCE = evidence;
      env.PACK_ARTIFACT_ID = artifact;
      env.GITHUB_OUTPUT = join(cwd, "recheck-output");
      return run("recheck");
    },
    pack(plan: unknown) {
      writeFileSync(
        join(cwd, "publish-plan.json"),
        JSON.stringify({ version: 1, plan }),
      );
      return run("pack", cwd);
    },
    evidence() {
      const output = readFileSync(join(cwd, "outputs"), "utf8").trim();
      assert.match(output, /^evidence=/u);
      return output.slice("evidence=".length);
    },
  };
}

void test("Hub CLI alone requires no latest harnesses, even when Star is only tagged", (t) => {
  const release = runner(t);
  const result = release.pack([[hub], [{ ...star, kind: "tag-only" }]]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.deepEqual(JSON.parse(release.evidence()), {
    sha: "abc123",
    star: false,
  });
  const recheck = release.recheck(release.evidence());
  assert.equal(recheck.status, 0, recheck.stderr);
  assert.equal(
    readFileSync(release.env.GITHUB_OUTPUT!, "utf8"),
    "artifact=347\n",
  );
});

void test("setup and compatibility failures withhold release evidence and still run available checks", (t) => {
  for (const stage of ["SETUP_STATUS", "TEST_STATUS"]) {
    const release = runner(t);
    release.env[stage] = "1";
    const result = release.pack([[hub, star]]);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /test:harnesses/u);
    assert.equal(existsSync(release.env.GITHUB_OUTPUT!), false);
  }
});

void test("Star alone or in a mixed batch needs latest acceptance on the checked commit", (t) => {
  for (const plan of [[[star]], [[hub], [star]]]) {
    const release = runner(t);
    const result = release.pack(plan);
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /setup:verification-env --channel latest --manifest /u,
    );
    assert.match(
      result.stdout,
      /test:harnesses .* --manifest .* --reuse-pinned/u,
    );
    assert.deepEqual(JSON.parse(release.evidence()), {
      sha: "abc123",
      star: true,
      versions: latest,
    });
    const recheck = release.recheck(release.evidence());
    assert.equal(recheck.status, 0, recheck.stderr);
    assert.equal(
      readFileSync(release.env.GITHUB_OUTPUT!, "utf8"),
      "artifact=347\n",
    );
  }
});

void test("an unknown pack plan cannot silently skip the Star gate", (t) => {
  const release = runner(t);
  for (const plan of [
    [hub],
    [[{ ...star, kind: "unknown" }]],
    [[{ kind: "publish" }]],
  ]) {
    const result = release.pack(plan);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Invalid Changesets pack plan/u);
  }
});

void test("daily runs test every latest version without reusing release results", (t) => {
  const daily = runner(t);
  const result = daily.run("daily");
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /setup:verification-env --channel latest --manifest /u,
  );
  assert.match(result.stdout, /test:harnesses .* --manifest /u);
  assert.doesNotMatch(result.stdout, /--reuse-pinned/u);
  assert.equal(existsSync(daily.env.GITHUB_OUTPUT!), false);
});

void test("a missing or unverified harness blocks a release even after a zero exit", (t) => {
  const release = runner(t);
  for (const manifest of [
    latest.slice(1),
    [...latest.slice(1), latest[1]],
    [{ ...latest[0], error: "download unavailable" }, ...latest.slice(1)],
  ]) {
    release.env.MANIFEST = JSON.stringify(manifest);
    const result = release.pack([[star]]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /codex/u);
    assert.equal(existsSync(release.env.GITHUB_OUTPUT!), false);
  }
});

void test("publishing requires both a pack artifact and evidence for this commit", (t) => {
  const release = runner(t);
  const evidence = JSON.stringify({ sha: "abc123", star: false });
  for (const result of [
    release.recheck("", "347"),
    release.recheck(evidence, ""),
    release.recheck(JSON.stringify({ sha: "other", star: false })),
    release.recheck(JSON.stringify({ sha: "abc123" })),
  ]) {
    assert.notEqual(result.status, 0);
    assert.equal(existsSync(release.env.GITHUB_OUTPUT!), false);
  }
});

void test("a version change or an unreachable source after approval prevents the whole upload", (t) => {
  for (const issue of ["updated", "unavailable", "both"]) {
    const release = runner(t);
    const result = release.pack([[star, hub]]);
    assert.equal(result.status, 0, result.stderr);
    if (issue !== "unavailable") release.env.UPDATED = "@opencode/cli";
    if (issue !== "updated") release.env.UNAVAILABLE = "@openai/codex";
    const recheck = release.recheck(release.evidence());
    assert.notEqual(recheck.status, 0);
    if (issue !== "unavailable") {
      assert.match(recheck.stderr, /opencode.*1\.0\.0.*2\.0\.0/u);
    }
    if (issue !== "updated") {
      assert.match(recheck.stderr, /codex.*UNVERIFIED.*503/u);
    }
    assert.equal(existsSync(release.env.GITHUB_OUTPUT!), false);
  }
});

void test("setup reuses verified installations and retains every failure without activating a corrupt archive", (t) => {
  const { cwd, upstream, env } = runner(t);
  const root = join(cwd, "verification");
  const manifest = join(cwd, "selected.json");
  env.STAR_VERIFICATION_HARNESS_DIR = root;
  env.UNAVAILABLE = "@minimax-ai/code";
  for (const [harness, output] of [
    ["codex", "codex-cli 1.0.0"],
    ["opencode", "2.0.0"],
  ] as const) {
    const bin = join(root, harness, "1.0.0", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, harness), `#!/bin/sh\necho "${output}"\n`, {
      mode: 0o755,
    });
  }
  writeFileSync(
    join(cwd, "curl"),
    `#!/bin/sh
while [ "$#" -gt 1 ]; do
  if [ "$1" = --output ]; then printf 'corrupted' > "$2"; exit 0; fi
  shift
done
exit 1
`,
    { mode: 0o755 },
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      upstream,
      join(import.meta.dirname, "setup-verification-env.ts"),
      "--channel",
      "latest",
      "--manifest",
      manifest,
    ],
    { cwd, env, encoding: "utf8" },
  );
  assert.equal(result.status, 1);
  const entries = JSON.parse(readFileSync(manifest, "utf8"));
  assert.deepEqual(
    entries.map((item: { harness: string }) => item.harness),
    ["codex", "opencode", "mcode", "agy"],
  );
  assert.equal(entries[0].version, "1.0.0");
  assert.equal(entries[0].error, undefined);
  assert.equal(entries[1].actualVersion, "2.0.0");
  assert.match(entries[1].error, /version mismatch/u);
  assert.match(entries[2].error, /HTTP 503/u);
  assert.match(entries[3].error, /SHA-512 checksum mismatch/u);
  assert.equal(existsSync(join(root, "agy", "1.0.0")), false);
});
