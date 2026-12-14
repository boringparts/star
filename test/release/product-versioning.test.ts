import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";

import {
  ReleasePlanError,
  resolveProductReleasePlan,
  type ReleasePlanErrorCode,
} from "../../scripts/release/release-plan.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

async function copyWorkspaceManifests(
  sourceRoot: string,
  targetRoot: string,
): Promise<void> {
  for (const fileName of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
  ]) {
    await cp(path.join(sourceRoot, fileName), path.join(targetRoot, fileName));
  }
  await cp(
    path.join(sourceRoot, ".changeset"),
    path.join(targetRoot, ".changeset"),
    { recursive: true },
  );

  for (const groupDir of ["apps", "packages"]) {
    const sourceGroupPath = path.join(sourceRoot, groupDir);
    const entries = await readdir(sourceGroupPath, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const pkgDir = path.join(targetRoot, groupDir, entry.name);
      await mkdir(pkgDir, { recursive: true });
      await cp(
        path.join(sourceGroupPath, entry.name, "package.json"),
        path.join(pkgDir, "package.json"),
      );
    }
  }
}

async function createIsolatedWorkspace(): Promise<{
  readonly rootDir: string;
  readonly cleanup: () => Promise<void>;
}> {
  const rootDir = await mkdtemp(path.join(tmpdir(), "star-versioning-"));
  try {
    await copyWorkspaceManifests(REPO_ROOT, rootDir);
    await setProductVersions(rootDir, {
      star: "0.0.0",
      starHub: "0.0.0",
      api: "0.0.0",
    });
  } catch (error) {
    await rm(rootDir, { recursive: true, force: true });
    throw error;
  }
  return {
    rootDir,
    cleanup: async () => {
      await rm(rootDir, { recursive: true, force: true });
    },
  };
}

async function runPnpmChangeset(
  workspaceRoot: string,
  args: readonly string[],
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const binDir = path.join(REPO_ROOT, "node_modules/.bin");
  return await execFileAsync(
    "pnpm",
    ["--config.verifyDepsBeforeRun=false", "exec", "changeset", ...args],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH ?? ""}`,
        PNPM_CONFIG_REGISTRY: "http://127.0.0.1:9",
        PNPM_CONFIG_OFFLINE: "true",
        npm_config_registry: "http://127.0.0.1:9",
        npm_config_offline: "true",
      },
      encoding: "utf8",
    },
  );
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  assert.ok(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
    "Expected JSON object",
  );
  return { ...parsed };
}

async function readPackageManifest(
  workspaceRoot: string,
  relativeDir: string,
): Promise<Record<string, unknown>> {
  const raw = await readFile(
    path.join(workspaceRoot, relativeDir, "package.json"),
    "utf8",
  );
  return parseJsonRecord(raw);
}

async function updateJsonFile(
  filePath: string,
  updater: (current: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const current = parseJsonRecord(await readFile(filePath, "utf8"));
  await writeFile(
    filePath,
    `${JSON.stringify(updater(current), null, 2)}\n`,
    "utf8",
  );
}

async function setProductVersions(
  workspaceRoot: string,
  versions: {
    readonly star: string;
    readonly starHub: string;
    readonly api: string;
  },
): Promise<void> {
  await updateJsonFile(
    path.join(workspaceRoot, "packages/star/package.json"),
    (manifest) => ({ ...manifest, version: versions.star }),
  );
  await updateJsonFile(
    path.join(workspaceRoot, "packages/star-hub/package.json"),
    (manifest) => ({ ...manifest, version: versions.starHub }),
  );
  await updateJsonFile(
    path.join(workspaceRoot, "apps/api/package.json"),
    (manifest) => ({ ...manifest, version: versions.api }),
  );
}

async function expectReleasePlanError(
  action: () => Promise<unknown>,
  expectedCode: ReleasePlanErrorCode,
  messagePattern: RegExp,
): Promise<ReleasePlanError> {
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof ReleasePlanError,
    `Expected ReleasePlanError(${expectedCode}), got ${String(caught)}`,
  );
  assert.equal(caught.code, expectedCode);
  assert.match(caught.message, messagePattern);
  return caught;
}

void describe("product release plan and Changesets synchronization", () => {
  void it("bumps all three product components to 0.1.0 when only @star/api has a minor changeset", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await writeFile(
        path.join(workspace.rootDir, ".changeset/hub-archive-query.md"),
        '---\n"@star/api": minor\n---\n\nAdd hub archive query filtering.\n',
        "utf8",
      );

      await runPnpmChangeset(workspace.rootDir, ["version"]);

      assert.equal(
        (await readPackageManifest(workspace.rootDir, "packages/star")).version,
        "0.1.0",
      );
      assert.equal(
        (await readPackageManifest(workspace.rootDir, "packages/star-hub"))
          .version,
        "0.1.0",
      );
      assert.equal(
        (await readPackageManifest(workspace.rootDir, "apps/api")).version,
        "0.1.0",
      );
      for (const internalDir of [
        "packages/protocol",
        "packages/e2e",
        "packages/tooling-config",
      ]) {
        const internalManifest = await readPackageManifest(
          workspace.rootDir,
          internalDir,
        );
        assert.equal(internalManifest.version, "0.0.0");
        assert.equal(internalManifest.private, true);
      }

      const apiManifest = await readPackageManifest(
        workspace.rootDir,
        "apps/api",
      );
      assert.equal(apiManifest.version, "0.1.0");
      assert.equal(apiManifest.private, true);

      const plan = await resolveProductReleasePlan({
        workspaceRoot: workspace.rootDir,
        mode: "release",
      });
      assert.equal(plan.productVersion, "0.1.0");
      assert.deepEqual(plan.fixedGroup, [
        "@boringparts/star",
        "@boringparts/star-hub",
        "@star/api",
      ]);
      assert.deepEqual(plan.npmTargets, [
        {
          name: "@boringparts/star",
          version: "0.1.0",
          packageDir: path.join(workspace.rootDir, "packages/star"),
          expectedBin: "star",
        },
        {
          name: "@boringparts/star-hub",
          version: "0.1.0",
          packageDir: path.join(workspace.rootDir, "packages/star-hub"),
          expectedBin: "star-hub",
        },
      ]);
      assert.deepEqual(plan.hubTarget, {
        apiPackageName: "@star/api",
        version: "0.1.0",
        packageDir: path.join(workspace.rootDir, "apps/api"),
        imageRepository: "ghcr.io/boringparts/star-hub",
      });
      assert.deepEqual(plan.changesetsPublishPlan, {
        version: 1,
        plan: [
          [
            {
              kind: "publish",
              name: "@boringparts/star",
              version: "0.1.0",
              access: "public",
              tag: "latest",
            },
            {
              kind: "publish",
              name: "@boringparts/star-hub",
              version: "0.1.0",
              access: "public",
              tag: "latest",
            },
          ],
        ],
      });

      const apiChangelog = await readFile(
        path.join(workspace.rootDir, "apps/api/CHANGELOG.md"),
        "utf8",
      );
      assert.match(apiChangelog, /^## 0\.1\.0/mu);
      assert.equal(
        plan.changesetsPublishPlan.plan
          .flat()
          .every((entry) => entry.kind === "publish"),
        true,
      );
      assert.deepEqual(
        plan.changesetsPublishPlan.plan.flat().map((entry) => entry.name),
        ["@boringparts/star", "@boringparts/star-hub"],
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("resolves the complete target plan offline without invoking network fetch", async (t) => {
    const workspace = await createIsolatedWorkspace();
    let fetchCalls = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      fetchCalls += 1;
      throw new Error(
        "resolveProductReleasePlan must not perform network calls",
      );
    };
    t.after(() => {
      globalThis.fetch = originalFetch;
    });

    try {
      await setProductVersions(workspace.rootDir, {
        star: "0.1.0",
        starHub: "0.1.0",
        api: "0.1.0",
      });
      const plan = await resolveProductReleasePlan({
        workspaceRoot: workspace.rootDir,
        mode: "release",
      });
      assert.equal(fetchCalls, 0);
      assert.equal(plan.changesetsPublishPlan.plan.flat().length, 2);
    } finally {
      await workspace.cleanup();
    }
  });

  for (const targetPackage of [
    "@boringparts/star",
    "@boringparts/star-hub",
  ] as const) {
    void it(`bumps all three product components to 0.1.0 when only ${targetPackage} has a minor changeset`, async () => {
      const workspace = await createIsolatedWorkspace();
      try {
        await writeFile(
          path.join(workspace.rootDir, ".changeset/cli-feature.md"),
          `---\n"${targetPackage}": minor\n---\n\nAdd CLI command option.\n`,
          "utf8",
        );

        await runPnpmChangeset(workspace.rootDir, ["version"]);
        const plan = await resolveProductReleasePlan({
          workspaceRoot: workspace.rootDir,
          mode: "release",
        });

        assert.equal(plan.productVersion, "0.1.0");
        assert.equal(plan.npmTargets[0].version, "0.1.0");
        assert.equal(plan.npmTargets[1].version, "0.1.0");
        assert.equal(plan.hubTarget.version, "0.1.0");
        assert.equal(
          (await readPackageManifest(workspace.rootDir, "packages/protocol"))
            .version,
          "0.0.0",
        );
      } finally {
        await workspace.cleanup();
      }
    });
  }

  void it("advances 0.1.0 via patch fix to 0.1.1 and 0.x minor feature or breaking change to 0.2.0", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await writeFile(
        path.join(workspace.rootDir, ".changeset/initial-release.md"),
        '---\n"@boringparts/star": minor\n---\n\nInitial 0.1.0 release.\n',
        "utf8",
      );
      await runPnpmChangeset(workspace.rootDir, ["version"]);

      await writeFile(
        path.join(workspace.rootDir, ".changeset/patch-fix.md"),
        '---\n"@boringparts/star-hub": patch\n---\n\nFix export timestamp formatting.\n',
        "utf8",
      );
      await runPnpmChangeset(workspace.rootDir, ["version"]);
      const patchPlan = await resolveProductReleasePlan({
        workspaceRoot: workspace.rootDir,
        mode: "release",
      });
      assert.equal(patchPlan.productVersion, "0.1.1");
      assert.equal(patchPlan.hubTarget.version, "0.1.1");

      await writeFile(
        path.join(workspace.rootDir, ".changeset/minor-breaking.md"),
        '---\n"@star/api": minor\n---\n\nBREAKING CHANGE: Require new archive schema version.\n',
        "utf8",
      );
      await runPnpmChangeset(workspace.rootDir, ["version"]);
      const minorPlan = await resolveProductReleasePlan({
        workspaceRoot: workspace.rootDir,
        mode: "release",
      });
      assert.equal(minorPlan.productVersion, "0.2.0");
      assert.equal(minorPlan.npmTargets[0].version, "0.2.0");
      assert.equal(minorPlan.npmTargets[1].version, "0.2.0");
      assert.equal(minorPlan.hubTarget.version, "0.2.0");
    } finally {
      await workspace.cleanup();
    }
  });

  void it("requires no changeset and preserves versions when only README or Skill files change", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await writeFile(
        path.join(workspace.rootDir, "README.md"),
        "# Star\n\nInitial docs.\n",
        "utf8",
      );
      await mkdir(path.join(workspace.rootDir, "skills/star"), {
        recursive: true,
      });
      await writeFile(
        path.join(workspace.rootDir, "skills/star/SKILL.md"),
        "---\nname: star\ndescription: Node CLI skill\n---\n\nInitial skill.\n",
        "utf8",
      );

      await execFileAsync("git", ["init", "-b", "main"], {
        cwd: workspace.rootDir,
      });
      await execFileAsync(
        "git",
        ["config", "user.email", "release-test@example.invalid"],
        { cwd: workspace.rootDir },
      );
      await execFileAsync("git", ["config", "user.name", "Release Test"], {
        cwd: workspace.rootDir,
      });
      await execFileAsync("git", ["add", "."], { cwd: workspace.rootDir });
      await execFileAsync("git", ["commit", "-m", "Baseline"], {
        cwd: workspace.rootDir,
      });
      await execFileAsync("git", ["checkout", "-b", "docs-only"], {
        cwd: workspace.rootDir,
      });

      await writeFile(
        path.join(workspace.rootDir, "README.md"),
        "# Star\n\nUpdated quickstart guide.\n",
        "utf8",
      );
      await writeFile(
        path.join(workspace.rootDir, "skills/star/SKILL.md"),
        "---\nname: star\ndescription: Node CLI skill\n---\n\nUpdated guidance.\n",
        "utf8",
      );
      await execFileAsync("git", ["add", "README.md", "skills/star/SKILL.md"], {
        cwd: workspace.rootDir,
      });
      await execFileAsync("git", ["commit", "-m", "Update README and Skill"], {
        cwd: workspace.rootDir,
      });

      const statusPath = path.join(workspace.rootDir, "changeset-status.json");
      await runPnpmChangeset(workspace.rootDir, [
        "status",
        "--since",
        "main",
        "--output",
        statusPath,
      ]);
      const status = parseJsonRecord(await readFile(statusPath, "utf8"));
      assert.deepEqual(status.changesets, []);
      assert.deepEqual(status.releases, []);

      await assert.rejects(
        async () => await runPnpmChangeset(workspace.rootDir, ["version"]),
        (error: unknown) =>
          error instanceof Error &&
          "stdout" in error &&
          typeof error.stdout === "string" &&
          error.stdout.includes("No unreleased changesets found"),
      );

      const candidatePlan = await resolveProductReleasePlan({
        workspaceRoot: workspace.rootDir,
        mode: "candidate",
      });
      assert.equal(candidatePlan.productVersion, "0.0.0");

      const strictSemverPattern =
        /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
      const starVersion = (
        await readPackageManifest(REPO_ROOT, "packages/star")
      ).version;
      const starHubVersion = (
        await readPackageManifest(REPO_ROOT, "packages/star-hub")
      ).version;
      const apiVersion = (await readPackageManifest(REPO_ROOT, "apps/api"))
        .version;
      assert.equal(typeof starVersion, "string");
      assert.match(String(starVersion), strictSemverPattern);
      assert.equal(starHubVersion, starVersion);
      assert.equal(apiVersion, starVersion);
      for (const internalDir of [
        "packages/protocol",
        "packages/e2e",
        "packages/tooling-config",
      ]) {
        const internalManifest = await readPackageManifest(
          REPO_ROOT,
          internalDir,
        );
        assert.equal(internalManifest.version, "0.0.0");
        assert.equal(internalManifest.private, true);
      }
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects invalid .changeset/config.json settings and active pre-release state with CHANGESET_CONFIG_INVALID", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await updateJsonFile(
        path.join(workspace.rootDir, ".changeset/config.json"),
        (config) => ({
          ...config,
          privatePackages: { version: true, tag: true },
        }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "CHANGESET_CONFIG_INVALID",
        /privatePackages/u,
      );

      await updateJsonFile(
        path.join(workspace.rootDir, ".changeset/config.json"),
        (config) => ({
          ...config,
          access: "restricted",
          privatePackages: { version: true, tag: false },
        }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "CHANGESET_CONFIG_INVALID",
        /access/u,
      );

      await cp(
        path.join(REPO_ROOT, ".changeset/config.json"),
        path.join(workspace.rootDir, ".changeset/config.json"),
      );
      await updateJsonFile(
        path.join(workspace.rootDir, ".changeset/config.json"),
        (config) => ({ ...config, baseBranch: "develop" }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "CHANGESET_CONFIG_INVALID",
        /baseBranch/u,
      );

      await cp(
        path.join(REPO_ROOT, ".changeset/config.json"),
        path.join(workspace.rootDir, ".changeset/config.json"),
      );
      await updateJsonFile(
        path.join(workspace.rootDir, ".changeset/config.json"),
        (config) => ({ ...config, commit: true }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "CHANGESET_CONFIG_INVALID",
        /commit/u,
      );

      await cp(
        path.join(REPO_ROOT, ".changeset/config.json"),
        path.join(workspace.rootDir, ".changeset/config.json"),
      );
      await writeFile(
        path.join(workspace.rootDir, ".changeset/pre.json"),
        '{"mode":"pre","tag":"alpha"}\n',
        "utf8",
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "CHANGESET_CONFIG_INVALID",
        /pre\.json/u,
      );

      await rm(path.join(workspace.rootDir, ".changeset/pre.json"));
      await writeFile(
        path.join(workspace.rootDir, ".changeset/config.json"),
        "{ invalid json",
        "utf8",
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "CHANGESET_CONFIG_INVALID",
        /Invalid JSON/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects drifted Changesets fixed group with FIXED_GROUP_MISMATCH", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await updateJsonFile(
        path.join(workspace.rootDir, ".changeset/config.json"),
        (config) => ({
          ...config,
          fixed: [["@boringparts/star", "@boringparts/star-hub"]],
        }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "FIXED_GROUP_MISMATCH",
        /@star\/api/u,
      );

      await updateJsonFile(
        path.join(workspace.rootDir, ".changeset/config.json"),
        (config) => ({
          ...config,
          fixed: [
            [
              "@boringparts/star",
              "@boringparts/star-hub",
              "@star/api",
              "@star/protocol",
            ],
          ],
        }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "FIXED_GROUP_MISMATCH",
        /@star\/protocol/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects missing public packages with PUBLIC_PACKAGE_MISSING", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await updateJsonFile(
        path.join(workspace.rootDir, "packages/star-hub/package.json"),
        (manifest) => ({ ...manifest, private: true }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "PUBLIC_PACKAGE_MISSING",
        /@boringparts\/star-hub/u,
      );

      await rm(path.join(workspace.rootDir, "packages/star-hub"), {
        recursive: true,
        force: true,
      });
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "PUBLIC_PACKAGE_MISSING",
        /@boringparts\/star-hub/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects internal packages without private: true with UNEXPECTED_PUBLIC_PACKAGE", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await updateJsonFile(
        path.join(workspace.rootDir, "apps/api/package.json"),
        (manifest) => ({ ...manifest, private: false }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "UNEXPECTED_PUBLIC_PACKAGE",
        /@star\/api/u,
      );

      await updateJsonFile(
        path.join(workspace.rootDir, "apps/api/package.json"),
        (manifest) => ({ ...manifest, private: true }),
      );
      await updateJsonFile(
        path.join(workspace.rootDir, "packages/protocol/package.json"),
        (manifest) => {
          const rest = { ...manifest };
          delete rest.private;
          return rest;
        },
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "UNEXPECTED_PUBLIC_PACKAGE",
        /@star\/protocol/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects non-release SemVer strings with INVALID_PRODUCT_SEMVER", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await setProductVersions(workspace.rootDir, {
        star: "0.1.0-alpha.1",
        starHub: "0.1.0-alpha.1",
        api: "0.1.0-alpha.1",
      });
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "INVALID_PRODUCT_SEMVER",
        /0\.1\.0-alpha\.1/u,
      );

      await setProductVersions(workspace.rootDir, {
        star: "01.0.0",
        starHub: "01.0.0",
        api: "01.0.0",
      });
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "INVALID_PRODUCT_SEMVER",
        /01\.0\.0/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects mismatched component versions and lists each component version with COMPONENT_VERSION_MISMATCH", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await setProductVersions(workspace.rootDir, {
        star: "0.1.0",
        starHub: "0.1.0",
        api: "0.2.0",
      });
      const error = await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "COMPONENT_VERSION_MISMATCH",
        /@boringparts\/star=0\.1\.0.*@boringparts\/star-hub=0\.1\.0.*@star\/api=0\.2\.0/u,
      );
      assert.deepEqual(error.details, {
        versions: {
          "@boringparts/star": "0.1.0",
          "@boringparts/star-hub": "0.1.0",
          "@star/api": "0.2.0",
        },
      });
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects 0.0.0 in release mode with UNRELEASED_ZERO_VERSION while allowing candidate mode", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      const candidatePlan = await resolveProductReleasePlan({
        workspaceRoot: workspace.rootDir,
        mode: "candidate",
      });
      assert.equal(candidatePlan.productVersion, "0.0.0");

      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "release",
          }),
        "UNRELEASED_ZERO_VERSION",
        /0\.0\.0/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects unconsumed changeset markdown files in release mode with UNCONSUMED_CHANGESETS while ignoring README.md", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await setProductVersions(workspace.rootDir, {
        star: "0.1.0",
        starHub: "0.1.0",
        api: "0.1.0",
      });
      await writeFile(
        path.join(workspace.rootDir, ".changeset/README.md"),
        "# Changesets\n",
        "utf8",
      );

      const cleanPlan = await resolveProductReleasePlan({
        workspaceRoot: workspace.rootDir,
        mode: "release",
      });
      assert.equal(cleanPlan.productVersion, "0.1.0");

      await writeFile(
        path.join(workspace.rootDir, ".changeset/pending-change.md"),
        '---\n"@boringparts/star": patch\n---\n\nUnconsumed change.\n',
        "utf8",
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "release",
          }),
        "UNCONSUMED_CHANGESETS",
        /pending-change\.md/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });

  void it("rejects invalid public package metadata with PUBLIC_MANIFEST_INVALID", async () => {
    const workspace = await createIsolatedWorkspace();
    try {
      await updateJsonFile(
        path.join(workspace.rootDir, "packages/star/package.json"),
        (manifest) => ({ ...manifest, license: "ISC" }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "PUBLIC_MANIFEST_INVALID",
        /license/u,
      );

      await cp(
        path.join(REPO_ROOT, "packages/star/package.json"),
        path.join(workspace.rootDir, "packages/star/package.json"),
      );
      await updateJsonFile(
        path.join(workspace.rootDir, "packages/star-hub/package.json"),
        (manifest) => ({ ...manifest, engines: { node: ">=20.0.0" } }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "PUBLIC_MANIFEST_INVALID",
        /engines\.node/u,
      );

      await cp(
        path.join(REPO_ROOT, "packages/star-hub/package.json"),
        path.join(workspace.rootDir, "packages/star-hub/package.json"),
      );
      await updateJsonFile(
        path.join(workspace.rootDir, "packages/star/package.json"),
        (manifest) => ({ ...manifest, bin: { wrong: "./dist/cli.js" } }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "PUBLIC_MANIFEST_INVALID",
        /bin\.star/u,
      );

      await cp(
        path.join(REPO_ROOT, "packages/star/package.json"),
        path.join(workspace.rootDir, "packages/star/package.json"),
      );
      await updateJsonFile(
        path.join(workspace.rootDir, "packages/star-hub/package.json"),
        (manifest) => ({
          ...manifest,
          publishConfig: { access: "restricted" },
        }),
      );
      await expectReleasePlanError(
        () =>
          resolveProductReleasePlan({
            workspaceRoot: workspace.rootDir,
            mode: "candidate",
          }),
        "PUBLIC_MANIFEST_INVALID",
        /publishConfig\.access/u,
      );
    } finally {
      await workspace.cleanup();
    }
  });
});
