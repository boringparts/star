import { access, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Execution mode controlling zero-version and pending-changeset enforcement. */
export type ReleasePlanMode = "candidate" | "release";

/** Machine-readable diagnostic codes emitted when release plan validation fails. */
export type ReleasePlanErrorCode =
  | "CHANGESET_CONFIG_INVALID"
  | "FIXED_GROUP_MISMATCH"
  | "PUBLIC_PACKAGE_MISSING"
  | "UNEXPECTED_PUBLIC_PACKAGE"
  | "INVALID_PRODUCT_SEMVER"
  | "COMPONENT_VERSION_MISMATCH"
  | "UNRELEASED_ZERO_VERSION"
  | "UNCONSUMED_CHANGESETS"
  | "PUBLIC_MANIFEST_INVALID";

/** Offline product release target plan shared by artifact preparation and publication. */
export type ProductReleasePlan = {
  readonly productVersion: string;
  readonly fixedGroup: readonly [
    "@boringparts/star",
    "@boringparts/star-hub",
    "@star/api",
  ];
  readonly npmTargets: readonly [
    {
      readonly name: "@boringparts/star";
      readonly version: string;
      readonly packageDir: string;
      readonly expectedBin: "star";
    },
    {
      readonly name: "@boringparts/star-hub";
      readonly version: string;
      readonly packageDir: string;
      readonly expectedBin: "star-hub";
    },
  ];
  readonly hubTarget: {
    readonly apiPackageName: "@star/api";
    readonly version: string;
    readonly packageDir: string;
    readonly imageRepository: "ghcr.io/boringparts/star-hub";
  };
  readonly changesetsPublishPlan: {
    readonly version: 1;
    readonly plan: readonly [
      readonly [
        {
          readonly kind: "publish";
          readonly name: "@boringparts/star";
          readonly version: string;
          readonly access: "public";
          readonly tag: "latest";
        },
        {
          readonly kind: "publish";
          readonly name: "@boringparts/star-hub";
          readonly version: string;
          readonly access: "public";
          readonly tag: "latest";
        },
      ],
    ];
  };
};

/** Structured error thrown when workspace manifests or Changesets state violate release invariants. */
export class ReleasePlanError extends Error {
  readonly code: ReleasePlanErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: ReleasePlanErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ReleasePlanError";
    this.code = code;
    this.details = details;
  }
}

type JsonObject = Readonly<Record<string, unknown>>;

type DiscoveredPackage = {
  readonly name: string;
  readonly packageDir: string;
  readonly manifestPath: string;
  readonly manifest: JsonObject;
};

const FIXED_GROUP = [
  "@boringparts/star",
  "@boringparts/star-hub",
  "@star/api",
] as const;

const PUBLIC_TARGETS = [
  { name: "@boringparts/star", expectedBin: "star" },
  { name: "@boringparts/star-hub", expectedBin: "star-hub" },
] as const;

const PUBLIC_PACKAGE_NAMES = new Set<string>(
  PUBLIC_TARGETS.map((target) => target.name),
);

const STRICT_RELEASE_SEMVER =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

const VALID_CHANGESET_FORMATS = new Set<unknown>([
  "auto",
  "prettier",
  "oxfmt",
  "deno",
  "biome",
  "dprint",
  false,
]);

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isErrnoCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
}

async function readJsonObject(
  filePath: string,
  onInvalid: (reason: string) => ReleasePlanError,
): Promise<JsonObject> {
  let rawText: string;
  try {
    rawText = await readFile(filePath, "utf8");
  } catch (error) {
    throw onInvalid(
      `Unable to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText) as unknown;
  } catch (error) {
    throw onInvalid(
      `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!isRecord(parsed)) {
    throw onInvalid(`Expected JSON object in ${filePath}.`);
  }
  return parsed;
}

async function validateChangesetConfig(workspaceRoot: string): Promise<void> {
  const changesetDir = path.join(workspaceRoot, ".changeset");
  const prePath = path.join(changesetDir, "pre.json");
  if (await fileExists(prePath)) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `Prerelease state file ${prePath} is not permitted; exit prerelease mode before releasing.`,
      { prePath },
    );
  }

  const configPath = path.join(changesetDir, "config.json");
  const config = await readJsonObject(
    configPath,
    (reason) =>
      new ReleasePlanError("CHANGESET_CONFIG_INVALID", reason, { configPath }),
  );

  if (config.access !== "public") {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "access" must be "public", received ${JSON.stringify(config.access)}.`,
      { configPath, field: "access", actual: config.access },
    );
  }
  if (config.baseBranch !== "main") {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "baseBranch" must be "main", received ${JSON.stringify(config.baseBranch)}.`,
      { configPath, field: "baseBranch", actual: config.baseBranch },
    );
  }
  if (config.commit !== false) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "commit" must be false, received ${JSON.stringify(config.commit)}.`,
      { configPath, field: "commit", actual: config.commit },
    );
  }
  if (
    !isRecord(config.privatePackages) ||
    config.privatePackages.version !== true ||
    config.privatePackages.tag !== false
  ) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "privatePackages" must be { "version": true, "tag": false }, received ${JSON.stringify(config.privatePackages)}.`,
      { configPath, field: "privatePackages", actual: config.privatePackages },
    );
  }
  if (
    config.linked !== undefined &&
    (!Array.isArray(config.linked) || config.linked.length > 0)
  ) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "linked" must be empty, received ${JSON.stringify(config.linked)}.`,
      { configPath, field: "linked", actual: config.linked },
    );
  }
  if (
    config.ignore !== undefined &&
    (!Array.isArray(config.ignore) || config.ignore.length > 0)
  ) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "ignore" must be empty, received ${JSON.stringify(config.ignore)}.`,
      { configPath, field: "ignore", actual: config.ignore },
    );
  }
  if (
    config.stagedPublishing !== undefined &&
    config.stagedPublishing !== false
  ) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "stagedPublishing" must be false when specified, received ${JSON.stringify(config.stagedPublishing)}.`,
      {
        configPath,
        field: "stagedPublishing",
        actual: config.stagedPublishing,
      },
    );
  }
  if (
    config.updateInternalDependencies !== undefined &&
    config.updateInternalDependencies !== "patch" &&
    config.updateInternalDependencies !== "minor"
  ) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "updateInternalDependencies" must be "patch" or "minor", received ${JSON.stringify(config.updateInternalDependencies)}.`,
      {
        configPath,
        field: "updateInternalDependencies",
        actual: config.updateInternalDependencies,
      },
    );
  }
  if (
    config.format !== undefined &&
    !VALID_CHANGESET_FORMATS.has(config.format)
  ) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "format" is invalid: ${JSON.stringify(config.format)}.`,
      { configPath, field: "format", actual: config.format },
    );
  }

  if (
    config.fixed !== undefined &&
    (!Array.isArray(config.fixed) ||
      !config.fixed.every(
        (group) =>
          Array.isArray(group) &&
          group.every((entry) => typeof entry === "string"),
      ))
  ) {
    throw new ReleasePlanError(
      "CHANGESET_CONFIG_INVALID",
      `.changeset/config.json "fixed" must be an array of package name arrays, received ${JSON.stringify(config.fixed)}.`,
      { configPath, field: "fixed", actual: config.fixed },
    );
  }

  const fixedGroups = (config.fixed ?? []) as readonly (readonly string[])[];
  const expectedSet = new Set<string>(FIXED_GROUP);
  const actualGroup = fixedGroups.length === 1 ? fixedGroups[0] : undefined;
  const actualSet = new Set(actualGroup ?? []);
  const hasExactMatch =
    fixedGroups.length === 1 &&
    actualGroup !== undefined &&
    actualGroup.length === FIXED_GROUP.length &&
    actualSet.size === FIXED_GROUP.length &&
    FIXED_GROUP.every((name) => actualSet.has(name));

  if (!hasExactMatch) {
    const missing = FIXED_GROUP.filter((name) => !actualSet.has(name));
    const unexpected = [...actualSet].filter((name) => !expectedSet.has(name));
    throw new ReleasePlanError(
      "FIXED_GROUP_MISMATCH",
      `.changeset/config.json "fixed" must contain exactly one group [${FIXED_GROUP.join(", ")}]; got ${JSON.stringify(fixedGroups)} (missing: [${missing.join(", ")}], unexpected: [${unexpected.join(", ")}]).`,
      { configPath, expected: [FIXED_GROUP], actual: fixedGroups },
    );
  }
}

async function scanWorkspacePackages(
  workspaceRoot: string,
): Promise<readonly DiscoveredPackage[]> {
  const packages: DiscoveredPackage[] = [];
  const seenNames = new Set<string>();

  for (const groupDir of ["apps", "packages"]) {
    const groupPath = path.join(workspaceRoot, groupDir);
    let entries;
    try {
      entries = await readdir(groupPath, { withFileTypes: true });
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        continue;
      }
      throw error;
    }

    const sortedEntries = entries.toSorted((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of sortedEntries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const packageDir = path.join(groupPath, entry.name);
      const manifestPath = path.join(packageDir, "package.json");
      let rawText: string;
      try {
        rawText = await readFile(manifestPath, "utf8");
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
          continue;
        }
        throw error;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch (error) {
        throw new ReleasePlanError(
          "PUBLIC_MANIFEST_INVALID",
          `Invalid JSON in workspace manifest ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
          { manifestPath },
        );
      }
      if (
        !isRecord(parsed) ||
        typeof parsed.name !== "string" ||
        parsed.name.trim().length === 0
      ) {
        throw new ReleasePlanError(
          "PUBLIC_MANIFEST_INVALID",
          `Workspace manifest ${manifestPath} must be an object with a non-empty string "name".`,
          { manifestPath },
        );
      }
      if (seenNames.has(parsed.name)) {
        throw new ReleasePlanError(
          "PUBLIC_MANIFEST_INVALID",
          `Duplicate workspace package name "${parsed.name}" at ${manifestPath}.`,
          { name: parsed.name, manifestPath },
        );
      }
      seenNames.add(parsed.name);
      packages.push({
        name: parsed.name,
        packageDir,
        manifestPath,
        manifest: parsed,
      });
    }
  }

  return packages;
}

function validateWorkspaceVisibility(
  discovered: readonly DiscoveredPackage[],
): {
  readonly starPkg: DiscoveredPackage;
  readonly starHubPkg: DiscoveredPackage;
  readonly apiPkg: DiscoveredPackage;
} {
  const nonPrivatePackages = discovered.filter(
    (pkg) => pkg.manifest.private !== true,
  );
  const unexpectedPublic = nonPrivatePackages.filter(
    (pkg) => !PUBLIC_PACKAGE_NAMES.has(pkg.name),
  );
  if (unexpectedPublic.length > 0) {
    const details = unexpectedPublic.map((pkg) => ({
      name: pkg.name,
      manifestPath: pkg.manifestPath,
      private: pkg.manifest.private ?? null,
    }));
    throw new ReleasePlanError(
      "UNEXPECTED_PUBLIC_PACKAGE",
      `Internal workspace packages must declare "private": true; unexpected non-private packages: ${unexpectedPublic.map((pkg) => `${pkg.name} (${pkg.manifestPath})`).join(", ")}.`,
      { unexpectedPublic: details },
    );
  }

  const byName = new Map(discovered.map((pkg) => [pkg.name, pkg]));
  const missingPublicDetails: string[] = [];
  for (const target of PUBLIC_TARGETS) {
    const pkg = byName.get(target.name);
    if (pkg === undefined) {
      missingPublicDetails.push(`${target.name} (not found in workspace)`);
    } else if (pkg.manifest.private === true) {
      missingPublicDetails.push(
        `${target.name} (marked private: true at ${pkg.manifestPath})`,
      );
    }
  }
  if (missingPublicDetails.length > 0) {
    throw new ReleasePlanError(
      "PUBLIC_PACKAGE_MISSING",
      `Required public npm packages are missing or private: ${missingPublicDetails.join(", ")}.`,
      { missing: missingPublicDetails },
    );
  }

  const starPkg = byName.get("@boringparts/star")!;
  const starHubPkg = byName.get("@boringparts/star-hub")!;
  const apiPkg = byName.get("@star/api");
  if (apiPkg === undefined) {
    throw new ReleasePlanError(
      "FIXED_GROUP_MISMATCH",
      `Fixed group member "@star/api" was not found under apps/* or packages/*.`,
      { missingFixedMember: "@star/api" },
    );
  }

  return { starPkg, starHubPkg, apiPkg };
}

function readStrictReleaseVersion(pkg: DiscoveredPackage): string | undefined {
  const { version } = pkg.manifest;
  return typeof version === "string" && STRICT_RELEASE_SEMVER.test(version)
    ? version
    : undefined;
}

function validateComponentVersions(components: {
  readonly starPkg: DiscoveredPackage;
  readonly starHubPkg: DiscoveredPackage;
  readonly apiPkg: DiscoveredPackage;
}): string {
  const ordered: readonly DiscoveredPackage[] = [
    components.starPkg,
    components.starHubPkg,
    components.apiPkg,
  ];
  const validated = ordered.map((pkg) => ({
    pkg,
    version: readStrictReleaseVersion(pkg),
  }));
  const invalidSemvers = validated
    .filter((item) => item.version === undefined)
    .map(({ pkg }) => `${pkg.name}=${JSON.stringify(pkg.manifest.version)}`);

  if (invalidSemvers.length > 0) {
    throw new ReleasePlanError(
      "INVALID_PRODUCT_SEMVER",
      `Product components must use strict release SemVer (X.Y.Z without prerelease or build metadata); invalid versions: ${invalidSemvers.join(", ")}.`,
      { invalidSemvers },
    );
  }

  const starVersion = validated[0]?.version;
  const starHubVersion = validated[1]?.version;
  const apiVersion = validated[2]?.version;
  if (
    starVersion === undefined ||
    starHubVersion === undefined ||
    apiVersion === undefined
  ) {
    throw new ReleasePlanError(
      "INVALID_PRODUCT_SEMVER",
      "Product components must declare valid release SemVer strings.",
    );
  }
  const versionMap = {
    "@boringparts/star": starVersion,
    "@boringparts/star-hub": starHubVersion,
    "@star/api": apiVersion,
  } as const;

  if (new Set([starVersion, starHubVersion, apiVersion]).size !== 1) {
    throw new ReleasePlanError(
      "COMPONENT_VERSION_MISMATCH",
      `Product components must share an identical version before packing or publishing: @boringparts/star=${starVersion}, @boringparts/star-hub=${starHubVersion}, @star/api=${apiVersion}.`,
      { versions: versionMap },
    );
  }

  return starVersion;
}

async function validateReleaseReadiness(
  workspaceRoot: string,
  productVersion: string,
): Promise<void> {
  if (productVersion === "0.0.0") {
    throw new ReleasePlanError(
      "UNRELEASED_ZERO_VERSION",
      'Product version is still "0.0.0"; run and commit `changeset version` before running in release mode.',
      { productVersion },
    );
  }

  const changesetDir = path.join(workspaceRoot, ".changeset");
  const entries = await readdir(changesetDir, { withFileTypes: true });
  const unconsumed = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        !entry.name.startsWith(".") &&
        !/^README\.md$/iu.test(entry.name),
    )
    .map((entry) => entry.name)
    .toSorted((left, right) => left.localeCompare(right));

  if (unconsumed.length > 0) {
    throw new ReleasePlanError(
      "UNCONSUMED_CHANGESETS",
      `Unconsumed changeset files remain in .changeset/: ${unconsumed.join(", ")}. Run and commit \`changeset version\` before releasing.`,
      { unconsumedChangesets: unconsumed },
    );
  }
}

function validatePublicManifest(
  pkg: DiscoveredPackage,
  expectedBin: "star" | "star-hub",
): void {
  const issues: string[] = [];
  const { manifest } = pkg;

  if (manifest.license !== "MIT") {
    issues.push(
      `license must be "MIT", received ${JSON.stringify(manifest.license)}`,
    );
  }

  const nodeEngine = isRecord(manifest.engines)
    ? manifest.engines.node
    : undefined;
  if (nodeEngine !== ">=24.0.0") {
    issues.push(
      `engines.node must be ">=24.0.0", received ${JSON.stringify(nodeEngine)}`,
    );
  }

  const binRecord = isRecord(manifest.bin) ? manifest.bin : undefined;
  const binTarget = binRecord?.[expectedBin];
  if (
    binRecord === undefined ||
    typeof binTarget !== "string" ||
    binTarget.trim().length === 0 ||
    Object.keys(binRecord).length !== 1
  ) {
    issues.push(
      `bin.${expectedBin} must be the sole non-empty CLI entry, received ${JSON.stringify(manifest.bin)}`,
    );
  }

  const publishAccess = isRecord(manifest.publishConfig)
    ? manifest.publishConfig.access
    : undefined;
  if (publishAccess !== "public") {
    issues.push(
      `publishConfig.access must be "public", received ${JSON.stringify(publishAccess)}`,
    );
  }

  if (issues.length > 0) {
    throw new ReleasePlanError(
      "PUBLIC_MANIFEST_INVALID",
      `Public manifest ${pkg.name} (${pkg.manifestPath}) failed release metadata checks: ${issues.join("; ")}.`,
      { name: pkg.name, manifestPath: pkg.manifestPath, issues },
    );
  }
}

/**
 * Resolves and validates the complete offline product release plan from local workspace
 * manifests and `.changeset/config.json` without querying remote registries.
 */
export async function resolveProductReleasePlan(options: {
  readonly workspaceRoot: string;
  readonly mode: ReleasePlanMode;
}): Promise<ProductReleasePlan> {
  if (options.mode !== "candidate" && options.mode !== "release") {
    throw new RangeError(
      `Unsupported release plan mode: ${String(options.mode)}`,
    );
  }

  const workspaceRoot = path.resolve(options.workspaceRoot);
  await validateChangesetConfig(workspaceRoot);

  const discovered = await scanWorkspacePackages(workspaceRoot);
  const components = validateWorkspaceVisibility(discovered);
  const productVersion = validateComponentVersions(components);

  if (options.mode === "release") {
    await validateReleaseReadiness(workspaceRoot, productVersion);
  }

  validatePublicManifest(components.starPkg, "star");
  validatePublicManifest(components.starHubPkg, "star-hub");

  return {
    productVersion,
    fixedGroup: FIXED_GROUP,
    npmTargets: [
      {
        name: "@boringparts/star",
        version: productVersion,
        packageDir: components.starPkg.packageDir,
        expectedBin: "star",
      },
      {
        name: "@boringparts/star-hub",
        version: productVersion,
        packageDir: components.starHubPkg.packageDir,
        expectedBin: "star-hub",
      },
    ],
    hubTarget: {
      apiPackageName: "@star/api",
      version: productVersion,
      packageDir: components.apiPkg.packageDir,
      imageRepository: "ghcr.io/boringparts/star-hub",
    },
    changesetsPublishPlan: {
      version: 1,
      plan: [
        [
          {
            kind: "publish",
            name: "@boringparts/star",
            version: productVersion,
            access: "public",
            tag: "latest",
          },
          {
            kind: "publish",
            name: "@boringparts/star-hub",
            version: productVersion,
            access: "public",
            tag: "latest",
          },
        ],
      ],
    },
  };
}

const DEFAULT_WORKSPACE_ROOT = path.resolve(import.meta.dirname, "../..");

function parseReleasePlanCliArgs(argv: readonly string[]):
  | {
      readonly ok: true;
      readonly mode: ReleasePlanMode;
      readonly workspaceRoot: string;
      readonly json: boolean;
    }
  | { readonly ok: false; readonly message: string } {
  const effectiveArgv = argv[0] === "--" ? argv.slice(1) : argv;
  let mode: ReleasePlanMode = "release";
  let workspaceRoot = DEFAULT_WORKSPACE_ROOT;
  let json = false;

  for (let index = 0; index < effectiveArgv.length; index += 1) {
    const arg = effectiveArgv[index]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--mode") {
      const next = effectiveArgv[index + 1];
      if (next !== "candidate" && next !== "release") {
        return {
          ok: false,
          message: `--mode must be 'candidate' or 'release', got '${String(next)}'.`,
        };
      }
      mode = next;
      index += 1;
      continue;
    }
    if (arg === "--workspace-root") {
      const next = effectiveArgv[index + 1];
      if (
        next === undefined ||
        next.trim().length === 0 ||
        next.startsWith("-")
      ) {
        return {
          ok: false,
          message: "Missing directory value for --workspace-root.",
        };
      }
      workspaceRoot = path.resolve(next);
      index += 1;
      continue;
    }
    return { ok: false, message: `Unknown argument: ${arg}` };
  }

  return { ok: true, mode, workspaceRoot, json };
}

/**
 * CLI entry point for validating the product release plan (supporting `--mode release`
 * preflight checks in release workflows without touching remote registries).
 */
export async function runReleasePlanCli(
  argv: readonly string[] = process.argv.slice(2),
  streams: {
    readonly stdout: Pick<NodeJS.WritableStream, "write">;
    readonly stderr: Pick<NodeJS.WritableStream, "write">;
  } = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const parsed = parseReleasePlanCliArgs(argv);
  if (!parsed.ok) {
    streams.stderr.write(
      `${parsed.message}\nUsage: node --conditions=source scripts/release/release-plan.ts [--mode candidate|release] [--workspace-root <dir>] [--json]\n`,
    );
    return 2;
  }

  try {
    const plan = await resolveProductReleasePlan({
      workspaceRoot: parsed.workspaceRoot,
      mode: parsed.mode,
    });
    if (parsed.json) {
      streams.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
    } else {
      const npmSummary = plan.npmTargets
        .map((target) => `${target.name}@${target.version}`)
        .join(", ");
      streams.stdout.write(
        `Release plan (${parsed.mode}) verified: productVersion=${plan.productVersion}, npm=[${npmSummary}], hub=${plan.hubTarget.imageRepository}:${plan.hubTarget.version}\n`,
      );
    }
    return 0;
  } catch (error) {
    if (error instanceof ReleasePlanError) {
      if (parsed.json) {
        streams.stderr.write(
          `${JSON.stringify(
            {
              ok: false,
              code: error.code,
              message: error.message,
              ...(error.details !== undefined
                ? { details: error.details }
                : {}),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        streams.stderr.write(
          `Release plan (${parsed.mode}) failed [${error.code}]: ${error.message}\n`,
        );
      }
      return 1;
    }
    streams.stderr.write(
      `Release plan (${parsed.mode}) failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runReleasePlanCli().then((code) => {
    process.exitCode = code;
  });
}
