import { readFile } from "node:fs/promises";
import path from "node:path";

import type { HubPlatform } from "@star/tooling-config/hub-candidates";
import type { NpmCandidatePackageName } from "@star/tooling-config/npm-candidates";
import type { ReleaseBatchManifest } from "@star/tooling-config/release-batch";

import { parseStrictReleaseSemver } from "./npm-registry-client.ts";

export type ReleaseNotesErrorCode =
  | "RELEASE_NOTES_MISSING"
  | "RELEASE_NOTES_MIGRATION_MISSING"
  | "RELEASE_NOTES_INVALID";

/**
 * Structured error thrown when component changelogs are missing/empty or when
 * breaking/incompatible changes lack required impact, upgrade-order, or migration guidance.
 */
export class ReleaseNotesError extends Error {
  readonly code: ReleaseNotesErrorCode;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(
    code: ReleaseNotesErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
    cause?: unknown,
  ) {
    super(`[${code}] ${message}`, cause === undefined ? undefined : { cause });
    this.name = "ReleaseNotesError";
    this.code = code;
    this.details = details;
  }
}

export type ReleaseNotesChangelogSourceMap = {
  readonly star?: string | undefined;
  readonly starHub?: string | undefined;
  readonly api?: string | undefined;
  readonly "packages/star/CHANGELOG.md"?: string | undefined;
  readonly "packages/star-hub/CHANGELOG.md"?: string | undefined;
  readonly "apps/api/CHANGELOG.md"?: string | undefined;
  readonly "@boringparts/star"?: string | undefined;
  readonly "@boringparts/star-hub"?: string | undefined;
  readonly "@star/api"?: string | undefined;
};

export type BreakingMigrationGuidanceInput = {
  readonly impact?: string | undefined;
  readonly upgradeOrder?: string | readonly string[] | undefined;
  readonly migration?: string | readonly string[] | undefined;
};

export type ReleaseNotesNpmPackageInput = {
  readonly name: NpmCandidatePackageName;
  readonly version: string;
  readonly sha512Integrity: string;
  readonly sha256?: string | undefined;
};

export type ReleaseNotesHubPlatformInput = {
  readonly platform: HubPlatform;
  readonly platformManifestDigest: string;
  readonly imageId: string;
};

export type ReleaseNotesHubInput = {
  readonly imageRepository: "ghcr.io/boringparts/star-hub";
  readonly version: string;
  readonly multiArchIndexDigest: string;
  readonly platforms: readonly ReleaseNotesHubPlatformInput[];
};

export type GenerateProductReleaseNotesOptions = {
  readonly productVersion?: string | undefined;
  readonly gitCommitSha?: string | undefined;
  readonly batchId?: string | undefined;
  readonly repository?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly changelogs?: ReleaseNotesChangelogSourceMap | undefined;
  readonly batch?: ReleaseBatchManifest | undefined;
  readonly npmPackages?: readonly ReleaseNotesNpmPackageInput[] | undefined;
  readonly hub?: ReleaseNotesHubInput | undefined;
  readonly composeSha256?: string | undefined;
  readonly migration?: BreakingMigrationGuidanceInput | undefined;
  readonly breakingChanges?: boolean | undefined;
};

export type GenerateProductReleaseNotesResult = {
  readonly tagName: string;
  readonly title: string;
  readonly body: string;
  readonly hasBreakingChanges: boolean;
  readonly sharedChanges: readonly string[];
  readonly componentChanges: {
    readonly star: readonly string[];
    readonly starHub: readonly string[];
    readonly api: readonly string[];
  };
  readonly breakingDetails?:
    | {
        readonly items: readonly string[];
        readonly impact: string;
        readonly upgradeOrder: string;
        readonly migration: string;
      }
    | undefined;
};

type ComponentKey = "star" | "starHub" | "api";

type ComponentSpec = {
  readonly key: ComponentKey;
  readonly packageName:
    | "@boringparts/star"
    | "@boringparts/star-hub"
    | "@star/api";
  readonly changelogRelPath:
    | "packages/star/CHANGELOG.md"
    | "packages/star-hub/CHANGELOG.md"
    | "apps/api/CHANGELOG.md";
  readonly publicTitle:
    | "Node CLI & SDK (@boringparts/star)"
    | "Archive Query CLI (@boringparts/star-hub)"
    | "Hub Server (ghcr.io/boringparts/star-hub)";
};

const COMPONENT_SPECS: readonly ComponentSpec[] = [
  {
    key: "star",
    packageName: "@boringparts/star",
    changelogRelPath: "packages/star/CHANGELOG.md",
    publicTitle: "Node CLI & SDK (@boringparts/star)",
  },
  {
    key: "starHub",
    packageName: "@boringparts/star-hub",
    changelogRelPath: "packages/star-hub/CHANGELOG.md",
    publicTitle: "Archive Query CLI (@boringparts/star-hub)",
  },
  {
    key: "api",
    packageName: "@star/api",
    changelogRelPath: "apps/api/CHANGELOG.md",
    publicTitle: "Hub Server (ghcr.io/boringparts/star-hub)",
  },
];

const DEFAULT_REPOSITORY = "boringparts/star";
const PUBLIC_API_LABEL = "Hub Server (ghcr.io/boringparts/star-hub)";
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/u;

const INTERNAL_NOISE_PATTERNS = [
  /\bupdated dependencies\b/iu,
  /^no changes in this release\.?$/iu,
  /workspace:\*/iu,
  /@star\/protocol\b/iu,
  /@star\/tooling-config\b/iu,
  /@star\/e2e\b/iu,
];

const INTERNAL_PACKAGE_LEAK_PATTERN = /@star\/[A-Za-z0-9._-]+/iu;

const NEGATED_BREAKING_PATTERN =
  /\b(?:no|non[-\s]?|not|without)\s+(?:breaking|incompatible)\b|\bbackwards?[-\s]+compatible\b/iu;

const BREAKING_LINE_PATTERN =
  /\bBREAKING(?:[\s_-]+CHANGES?)?\b|(?:\[breaking\]|\(breaking\))|^(?:breaking|incompatible)\s*:|\bincompatible\s+(?:with|change|changes|upgrade|upgrades|schema|protocol|format|api|release|version|minor|archive)\b/iu;

const MIGRATION_FIELD_LINE_PATTERN =
  /^\s*(?:[-*]\s+)?(?:\*\*|__)?(impact|upgrade\s+order|migration(?:\s+(?:guidance|steps|requirements))?)(?::\s*(?:\*\*|__)|(?:\*\*|__)?\s*:)\s*(.*)$/iu;

const MIGRATION_SUBHEADING_PATTERN =
  /^#{3,4}\s+(impact|upgrade\s+order|migration(?:\s+(?:guidance|steps|requirements))?)\s*:?\s*$/iu;

type ParsedSectionData = {
  readonly component: ComponentSpec;
  readonly entries: readonly {
    readonly key: string;
    readonly text: string;
    readonly breaking: boolean;
  }[];
  readonly hasBreaking: boolean;
  readonly impactLines: readonly string[];
  readonly upgradeOrderLines: readonly string[];
  readonly migrationLines: readonly string[];
};

function normalizeGuidanceText(
  value: string | readonly string[] | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const joined =
    typeof value === "string"
      ? value.trim()
      : value
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .join("\n");
  return joined.length > 0 ? joined : undefined;
}

function sanitizePublicText(text: string): string {
  // Map internal API package references (including backticked forms and version suffixes)
  // to the public container product label so internal package names never leak.
  return text
    .replace(/`@star\/api(?:@[^\s`]+)?`/gu, PUBLIC_API_LABEL)
    .replace(/@star\/api(?:@[^\s,;.)\]]+)?/gu, PUBLIC_API_LABEL);
}

function isInternalNoiseLine(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return false;
  }
  const withoutBullet = trimmed.replace(/^[-*]\s+/u, "");
  if (INTERNAL_NOISE_PATTERNS.some((pattern) => pattern.test(withoutBullet))) {
    return true;
  }
  // After mapping `@star/api`, any remaining `@star/*` package name is internal noise.
  const mapped = sanitizePublicText(withoutBullet);
  return INTERNAL_PACKAGE_LEAK_PATTERN.test(mapped);
}

function isBreakingSignal(text: string): boolean {
  if (NEGATED_BREAKING_PATTERN.test(text)) {
    return false;
  }
  return BREAKING_LINE_PATTERN.test(text);
}

function normalizeDeduplicationKey(bulletText: string): string {
  // Strip optional leading commit prefix such as `abc1234:` or `[abc1234](...):`
  // so identical changesets deduplicate cleanly across components.
  const withoutCommit = bulletText
    .replace(
      /^(?:\[`?[0-9a-f]{7,40}`?\]\([^)]+\)|`?[0-9a-f]{7,40}`?):\s+/iu,
      "",
    )
    .replace(/\s+/gu, " ")
    .trim();
  return withoutCommit;
}

function extractVersionSection(
  markdown: string,
  productVersion: string,
): string | undefined {
  const lines = markdown.split(/\r?\n/u);
  let capturing = false;
  let inFence = false;
  const captured: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      if (capturing) {
        captured.push(line);
      }
      continue;
    }

    if (!inFence) {
      const h2Match = /^##(?!#)\s+(.+?)\s*$/u.exec(line);
      if (h2Match !== null) {
        const headingToken = h2Match[1]!.trim();
        const isTarget =
          headingToken === productVersion ||
          headingToken === `v${productVersion}` ||
          headingToken.startsWith(`${productVersion} `) ||
          headingToken.startsWith(`v${productVersion} `);
        if (capturing) {
          break;
        }
        if (isTarget) {
          capturing = true;
          continue;
        }
      }
    }

    if (capturing) {
      captured.push(line);
    }
  }

  return capturing ? captured.join("\n") : undefined;
}

function classifyGuidanceField(
  label: string,
): "impact" | "upgradeOrder" | "migration" {
  const normalized = label.toLowerCase().replace(/\s+/gu, " ").trim();
  if (normalized === "impact") {
    return "impact";
  }
  if (normalized === "upgrade order") {
    return "upgradeOrder";
  }
  return "migration";
}

function parseComponentSection(
  component: ComponentSpec,
  sectionText: string,
): ParsedSectionData {
  const lines = sectionText.split(/\r?\n/u);
  const entries: Array<{
    readonly key: string;
    readonly text: string;
    readonly breaking: boolean;
  }> = [];
  const impactLines: string[] = [];
  const upgradeOrderLines: string[] = [];
  const migrationLines: string[] = [];

  let currentSectionKind: "major" | "breaking" | "minor" | "patch" | "other" =
    "other";
  let currentGuidanceHeading:
    | "impact"
    | "upgradeOrder"
    | "migration"
    | undefined;
  let activeGuidanceField: "impact" | "upgradeOrder" | "migration" | undefined;
  let skipUpdatedDependenciesBlock = false;
  let inFence = false;
  let hasBreaking = false;

  let activeBulletLines: string[] | undefined;
  let activeBulletBreaking = false;

  const flushActiveBullet = (): void => {
    if (activeBulletLines === undefined) {
      return;
    }
    const cleanedLines = activeBulletLines
      .map((line) => sanitizePublicText(line))
      .filter((line) => !isInternalNoiseLine(line));
    activeBulletLines = undefined;

    if (cleanedLines.length === 0) {
      activeBulletBreaking = false;
      return;
    }

    const firstLine = cleanedLines[0]!.replace(/^[-*]\s+/u, "").trim();
    if (firstLine.length === 0 || isInternalNoiseLine(firstLine)) {
      activeBulletBreaking = false;
      return;
    }
    const restLines = cleanedLines.slice(1).map((line) => line.trimEnd());
    const combinedText =
      restLines.length > 0
        ? `${firstLine}\n${restLines.join("\n")}`
        : firstLine;
    const isBreakingItem =
      activeBulletBreaking || isBreakingSignal(combinedText);
    if (isBreakingItem) {
      hasBreaking = true;
    }
    entries.push({
      key: normalizeDeduplicationKey(combinedText),
      text: combinedText,
      breaking: isBreakingItem,
    });
    activeBulletBreaking = false;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      if (activeBulletLines !== undefined) {
        activeBulletLines.push(rawLine);
      }
      continue;
    }

    if (!inFence) {
      const guidanceSubheading = MIGRATION_SUBHEADING_PATTERN.exec(trimmed);
      if (guidanceSubheading !== null) {
        flushActiveBullet();
        skipUpdatedDependenciesBlock = false;
        activeGuidanceField = undefined;
        currentGuidanceHeading = classifyGuidanceField(guidanceSubheading[1]!);
        continue;
      }

      const h3Match = /^###(?!#)\s+(.+?)\s*$/u.exec(trimmed);
      if (h3Match !== null) {
        flushActiveBullet();
        skipUpdatedDependenciesBlock = false;
        currentGuidanceHeading = undefined;
        activeGuidanceField = undefined;
        const sub = h3Match[1]!.trim().toLowerCase();
        if (sub.includes("major")) {
          currentSectionKind = "major";
        } else if (sub.includes("breaking") || sub.includes("incompatible")) {
          currentSectionKind = "breaking";
        } else if (sub.includes("minor")) {
          currentSectionKind = "minor";
        } else if (sub.includes("patch")) {
          currentSectionKind = "patch";
        } else {
          currentSectionKind = "other";
        }
        continue;
      }

      if (trimmed.startsWith("#### ")) {
        flushActiveBullet();
        skipUpdatedDependenciesBlock = false;
        currentGuidanceHeading = undefined;
        activeGuidanceField = undefined;
        continue;
      }
    }

    if (currentGuidanceHeading !== undefined) {
      if (trimmed.length === 0) {
        continue;
      }
      const cleaned = sanitizePublicText(trimmed);
      if (!isInternalNoiseLine(cleaned)) {
        if (currentGuidanceHeading === "impact") {
          impactLines.push(cleaned);
        } else if (currentGuidanceHeading === "upgradeOrder") {
          upgradeOrderLines.push(cleaned);
        } else {
          migrationLines.push(cleaned);
        }
      }
      continue;
    }

    const fieldMatch = !inFence
      ? MIGRATION_FIELD_LINE_PATTERN.exec(rawLine)
      : null;
    if (fieldMatch !== null) {
      const targetField = classifyGuidanceField(fieldMatch[1]!);
      const inlineValue = sanitizePublicText(fieldMatch[2]!.trim());
      activeGuidanceField = targetField;
      if (inlineValue.length > 0 && !isInternalNoiseLine(inlineValue)) {
        if (targetField === "impact") {
          impactLines.push(inlineValue);
        } else if (targetField === "upgradeOrder") {
          upgradeOrderLines.push(inlineValue);
        } else {
          migrationLines.push(inlineValue);
        }
      }
      continue;
    }

    const isTopLevelBullet = !inFence && /^[-*]\s+/u.test(rawLine);
    if (isTopLevelBullet) {
      flushActiveBullet();
      activeGuidanceField = undefined;
      const withoutMarker = rawLine.replace(/^[-*]\s+/u, "").trim();
      if (
        /^(?:\[?[0-9a-f]{7,40}\]?(?:\([^)]+\))?:?\s*)?updated dependencies\b/iu.test(
          withoutMarker,
        )
      ) {
        skipUpdatedDependenciesBlock = true;
        continue;
      }
      skipUpdatedDependenciesBlock = false;
      if (isInternalNoiseLine(rawLine)) {
        continue;
      }
      activeBulletLines = [rawLine];
      activeBulletBreaking =
        currentSectionKind === "major" ||
        currentSectionKind === "breaking" ||
        isBreakingSignal(withoutMarker);
      if (activeBulletBreaking) {
        hasBreaking = true;
      }
      continue;
    }

    if (skipUpdatedDependenciesBlock) {
      if (/^\s+/u.test(rawLine) || trimmed.length === 0) {
        continue;
      }
      skipUpdatedDependenciesBlock = false;
    }

    if (activeGuidanceField !== undefined && /^\s+\S/u.test(rawLine)) {
      const cleaned = sanitizePublicText(trimmed);
      if (!isInternalNoiseLine(cleaned)) {
        if (activeGuidanceField === "impact") {
          impactLines.push(cleaned);
        } else if (activeGuidanceField === "upgradeOrder") {
          upgradeOrderLines.push(cleaned);
        } else {
          migrationLines.push(cleaned);
        }
      }
      continue;
    }

    if (activeBulletLines !== undefined) {
      if (trimmed.length === 0) {
        flushActiveBullet();
        activeGuidanceField = undefined;
        continue;
      }
      if (/^\s+/u.test(rawLine)) {
        if (!isInternalNoiseLine(rawLine)) {
          activeBulletLines.push(rawLine);
          if (isBreakingSignal(rawLine)) {
            activeBulletBreaking = true;
            hasBreaking = true;
          }
        }
        continue;
      }
      flushActiveBullet();
      activeGuidanceField = undefined;
    }

    if (trimmed.length === 0 || isInternalNoiseLine(trimmed)) {
      continue;
    }

    // Standalone paragraph text inside a release section (e.g., `No changes in this release.` already skipped).
    const sanitized = sanitizePublicText(trimmed);
    const breaking =
      currentSectionKind === "major" ||
      currentSectionKind === "breaking" ||
      isBreakingSignal(sanitized);
    if (breaking) {
      hasBreaking = true;
    }
    entries.push({
      key: normalizeDeduplicationKey(sanitized),
      text: sanitized,
      breaking,
    });
  }

  flushActiveBullet();

  if (
    entries.length > 0 &&
    (currentSectionKind === "major" || currentSectionKind === "breaking")
  ) {
    hasBreaking = true;
  }

  return {
    component,
    entries,
    hasBreaking,
    impactLines,
    upgradeOrderLines,
    migrationLines,
  };
}

function getInjectedChangelogText(
  changelogs: ReleaseNotesChangelogSourceMap | undefined,
  spec: ComponentSpec,
): string | undefined {
  if (changelogs === undefined) {
    return undefined;
  }
  return (
    changelogs[spec.packageName] ??
    changelogs[spec.changelogRelPath] ??
    changelogs[spec.key]
  );
}

async function loadComponentChangelog(
  spec: ComponentSpec,
  options: GenerateProductReleaseNotesOptions,
): Promise<string> {
  const injected = getInjectedChangelogText(options.changelogs, spec);
  if (injected !== undefined) {
    return injected;
  }
  if (options.workspaceRoot === undefined) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_MISSING",
      `Missing changelog input for ${spec.packageName} (${spec.changelogRelPath}).`,
      { packageName: spec.packageName, path: spec.changelogRelPath },
    );
  }
  const filePath = path.join(
    path.resolve(options.workspaceRoot),
    spec.changelogRelPath,
  );
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_MISSING",
      `Missing or unreadable changelog at '${filePath}' for ${spec.packageName}: ${error instanceof Error ? error.message : String(error)}`,
      { packageName: spec.packageName, path: filePath },
      error,
    );
  }
}

function mergeGuidanceParts(
  explicitValue: string | readonly string[] | undefined,
  parsedSections: readonly (readonly string[])[],
): string | undefined {
  const explicit = normalizeGuidanceText(explicitValue);
  if (explicit !== undefined) {
    const cleanedExplicit = sanitizePublicText(explicit);
    if (INTERNAL_PACKAGE_LEAK_PATTERN.test(cleanedExplicit)) {
      throw new ReleaseNotesError(
        "RELEASE_NOTES_INVALID",
        "Breaking-change migration guidance must not reference internal @star/* packages.",
      );
    }
    return cleanedExplicit;
  }

  const seen = new Set<string>();
  const collected: string[] = [];
  for (const lines of parsedSections) {
    for (const line of lines) {
      const normalized = line.trim();
      if (normalized.length > 0 && !seen.has(normalized)) {
        seen.add(normalized);
        collected.push(normalized);
      }
    }
  }
  return collected.length > 0 ? collected.join("\n") : undefined;
}

function formatBullet(text: string): string {
  const lines = text.split("\n");
  if (lines.length === 1) {
    return `- ${lines[0]!}`;
  }
  return [`- ${lines[0]!}`, ...lines.slice(1).map((line) => `  ${line}`)].join(
    "\n",
  );
}

/**
 * Generates deterministic English product release notes from the verified commit's
 * component changelogs, strips internal Changesets/workspace boilerplate, guards
 * breaking/incompatible changes with mandatory migration guidance, and renders
 * install/deploy guidance plus full artifact provenance.
 */
export async function generateProductReleaseNotes(
  options: GenerateProductReleaseNotesOptions,
): Promise<GenerateProductReleaseNotesResult> {
  const productVersion =
    options.productVersion ?? options.batch?.productVersion;
  const gitCommitSha = options.gitCommitSha ?? options.batch?.gitCommitSha;
  const batchId = options.batchId ?? options.batch?.batchId;
  const composeSha256 = options.composeSha256 ?? options.batch?.compose.sha256;
  const npmPackagesInput = options.npmPackages ?? options.batch?.npmPackages;
  const hubInput = options.hub;
  const batchHub = options.batch?.hub;

  if (
    productVersion === undefined ||
    parseStrictReleaseSemver(productVersion) === undefined ||
    productVersion === "0.0.0"
  ) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_INVALID",
      `Product release notes require a released strict SemVer version (not '0.0.0'), got '${String(productVersion)}'.`,
      { productVersion: productVersion ?? null },
    );
  }
  if (gitCommitSha === undefined || !GIT_SHA_PATTERN.test(gitCommitSha)) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_INVALID",
      `Product release notes require a 40-character lowercase gitCommitSha, got '${String(gitCommitSha)}'.`,
      { gitCommitSha: gitCommitSha ?? null },
    );
  }
  if (batchId === undefined || batchId.trim().length === 0) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_INVALID",
      "Product release notes require a non-empty batchId.",
    );
  }

  const repository = (options.repository ?? DEFAULT_REPOSITORY).trim();
  if (!REPOSITORY_PATTERN.test(repository)) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_INVALID",
      `Invalid GitHub repository '${repository}'; expected '<owner>/<repo>'.`,
      { repository },
    );
  }

  const starPkg = npmPackagesInput?.find(
    (entry) => entry.name === "@boringparts/star",
  );
  const starHubPkg = npmPackagesInput?.find(
    (entry) => entry.name === "@boringparts/star-hub",
  );
  if (starPkg === undefined || starHubPkg === undefined) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_INVALID",
      "Product release notes require both @boringparts/star and @boringparts/star-hub artifact digests.",
    );
  }

  const hubMultiArchDigest =
    hubInput?.multiArchIndexDigest ?? batchHub?.multiArchIndexDigest;
  const hubPlatformsRaw = hubInput?.platforms ?? batchHub?.platforms;
  const amd64 = hubPlatformsRaw?.find((p) => p.platform === "linux/amd64");
  const arm64 = hubPlatformsRaw?.find((p) => p.platform === "linux/arm64");
  if (
    hubMultiArchDigest === undefined ||
    amd64 === undefined ||
    arm64 === undefined
  ) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_INVALID",
      "Product release notes require dual-arch Hub digests (multiArchIndexDigest, linux/amd64, and linux/arm64).",
    );
  }

  const parsedSections: ParsedSectionData[] = [];
  for (const spec of COMPONENT_SPECS) {
    const rawChangelog = await loadComponentChangelog(spec, options);
    const extracted = extractVersionSection(rawChangelog, productVersion);
    if (extracted === undefined) {
      throw new ReleaseNotesError(
        "RELEASE_NOTES_MISSING",
        `Missing '## ${productVersion}' section in ${spec.changelogRelPath} (${spec.packageName}).`,
        {
          packageName: spec.packageName,
          path: spec.changelogRelPath,
          productVersion,
        },
      );
    }
    parsedSections.push(parseComponentSection(spec, extracted));
  }

  // Deduplicate within each component first, preserving order.
  const dedupedPerComponent = parsedSections.map((section) => {
    const seen = new Set<string>();
    const unique: Array<{
      readonly key: string;
      readonly text: string;
      readonly breaking: boolean;
    }> = [];
    for (const entry of section.entries) {
      if (!seen.has(entry.key)) {
        seen.add(entry.key);
        unique.push(entry);
      }
    }
    return { section, unique };
  });

  const totalSubstantiveCount = dedupedPerComponent.reduce(
    (sum, item) => sum + item.unique.length,
    0,
  );
  if (totalSubstantiveCount === 0) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_MISSING",
      `No substantive release note entries found for version ${productVersion} across @boringparts/star, @boringparts/star-hub, and Hub Server after stripping internal dependency updates.`,
      { productVersion },
    );
  }

  // Count how many components contain each normalized bullet so shared bullets move into Shared Changes.
  const componentOccurrenceCount = new Map<string, number>();
  const preferredDisplayByKey = new Map<
    string,
    { readonly text: string; readonly breaking: boolean }
  >();
  for (const item of dedupedPerComponent) {
    for (const entry of item.unique) {
      componentOccurrenceCount.set(
        entry.key,
        (componentOccurrenceCount.get(entry.key) ?? 0) + 1,
      );
      const prev = preferredDisplayByKey.get(entry.key);
      if (prev === undefined || entry.text.length > prev.text.length) {
        preferredDisplayByKey.set(entry.key, {
          text: entry.text,
          breaking: entry.breaking || (prev?.breaking ?? false),
        });
      }
    }
  }

  const sharedChanges: string[] = [];
  const sharedKeys = new Set<string>();
  for (const item of dedupedPerComponent) {
    for (const entry of item.unique) {
      if (
        (componentOccurrenceCount.get(entry.key) ?? 0) >= 2 &&
        !sharedKeys.has(entry.key)
      ) {
        sharedKeys.add(entry.key);
        sharedChanges.push(preferredDisplayByKey.get(entry.key)!.text);
      }
    }
  }

  const componentSpecificMap = new Map<ComponentKey, readonly string[]>();
  for (const item of dedupedPerComponent) {
    const specific = item.unique
      .filter((entry) => !sharedKeys.has(entry.key))
      .map((entry) => entry.text);
    componentSpecificMap.set(item.section.component.key, specific);
  }

  const breakingItems: string[] = [];
  const seenBreakingKeys = new Set<string>();
  for (const item of dedupedPerComponent) {
    for (const entry of item.unique) {
      if (entry.breaking && !seenBreakingKeys.has(entry.key)) {
        seenBreakingKeys.add(entry.key);
        breakingItems.push(preferredDisplayByKey.get(entry.key)!.text);
      }
    }
  }

  const parsedSemver = parseStrictReleaseSemver(productVersion)!;
  const hasBreakingChanges =
    options.breakingChanges === true ||
    parsedSections.some((section) => section.hasBreaking) ||
    breakingItems.length > 0;

  let breakingDetails:
    | {
        readonly items: readonly string[];
        readonly impact: string;
        readonly upgradeOrder: string;
        readonly migration: string;
      }
    | undefined;

  if (hasBreakingChanges) {
    const impact = mergeGuidanceParts(
      options.migration?.impact,
      parsedSections.map((s) => s.impactLines),
    );
    const upgradeOrder = mergeGuidanceParts(
      options.migration?.upgradeOrder,
      parsedSections.map((s) => s.upgradeOrderLines),
    );
    const migration = mergeGuidanceParts(
      options.migration?.migration,
      parsedSections.map((s) => s.migrationLines),
    );

    const missingFields: string[] = [];
    if (impact === undefined) {
      missingFields.push("impact");
    }
    if (upgradeOrder === undefined) {
      missingFields.push("upgradeOrder");
    }
    if (migration === undefined) {
      missingFields.push("migration");
    }
    if (missingFields.length > 0) {
      const zeroXCrossMinorNote =
        parsedSemver.major === 0 &&
        parsedSemver.minor > 1 &&
        parsedSemver.patch === 0
          ? " (0.x cross-minor incompatible upgrade)"
          : "";
      throw new ReleaseNotesError(
        "RELEASE_NOTES_MIGRATION_MISSING",
        `Release ${productVersion}${zeroXCrossMinorNote} includes breaking/incompatible changes but is missing required guidance field(s): ${missingFields.join(", ")}. Provide non-empty Impact, Upgrade Order, and Migration requirements before releasing.`,
        {
          productVersion,
          missingFields,
          zeroXCrossMinor:
            parsedSemver.major === 0 &&
            parsedSemver.minor > 1 &&
            parsedSemver.patch === 0,
        },
      );
    }

    breakingDetails = {
      items:
        breakingItems.length > 0
          ? breakingItems
          : ["Incompatible changes declared for this release."],
      impact: impact!,
      upgradeOrder: upgradeOrder!,
      migration: migration!,
    };
  }

  const tagName = `v${productVersion}`;
  const title = `Star ${tagName}`;
  const composeRawUrl = `https://raw.githubusercontent.com/${repository}/${tagName}/compose.yaml`;
  const imageRepo = hubInput?.imageRepository ?? "ghcr.io/boringparts/star-hub";

  const sections: string[] = [];

  sections.push(
    `# ${title}\n\nUnified product release delivering synchronized CLI, Node.js SDK, and multi-architecture Hub Server artifacts from verified commit \`${gitCommitSha}\`.`,
  );

  if (breakingDetails !== undefined) {
    const breakingLines: string[] = [
      "## Breaking Changes & Upgrade Order",
      "",
      ...breakingDetails.items.map(formatBullet),
      "",
      "### Impact",
      breakingDetails.impact,
      "",
      "### Upgrade Order",
      breakingDetails.upgradeOrder,
      "",
      "### Migration Requirements",
      breakingDetails.migration,
    ];
    sections.push(breakingLines.join("\n"));
  }

  const changeBlocks: string[] = ["## What's Changed"];
  if (sharedChanges.length > 0) {
    changeBlocks.push(
      "",
      "### Product Highlights & Shared Changes",
      "",
      ...sharedChanges.map(formatBullet),
    );
  }
  for (const spec of COMPONENT_SPECS) {
    const bullets = componentSpecificMap.get(spec.key) ?? [];
    changeBlocks.push("", `### ${spec.publicTitle}`, "");
    if (bullets.length > 0) {
      changeBlocks.push(...bullets.map(formatBullet));
    } else {
      changeBlocks.push(
        sharedChanges.length > 0
          ? "- No component-specific changes beyond shared updates."
          : "- Synchronized with this product release.",
      );
    }
  }
  sections.push(changeBlocks.join("\n"));

  const minorSeries = `${String(parsedSemver.major)}.${String(parsedSemver.minor)}.x`;
  const installSection = [
    "## Installation & Deployment",
    "",
    "### Node CLI & SDK (`@boringparts/star`)",
    `- Pinned version: \`npm install -g @boringparts/star@${productVersion}\``,
    "- Track latest: `npm install -g @boringparts/star@latest`",
    `- SDK package install: \`npm install @boringparts/star@${productVersion}\` (or \`npm install @boringparts/star@latest\`)`,
    "- SDK entrypoints: `@boringparts/star` and `@boringparts/star/client` (identical runtime exports and TypeScript types)",
    "",
    "### Archive Query CLI (`@boringparts/star-hub`)",
    `- Pinned version: \`npm install -g @boringparts/star-hub@${productVersion}\``,
    "- Track latest: `npm install -g @boringparts/star-hub@latest`",
    "",
    "### Hub Server Container (`ghcr.io/boringparts/star-hub`, `linux/amd64` + `linux/arm64`)",
    `- Pinned image: \`docker pull ${imageRepo}:${productVersion}\``,
    `- Track latest: \`docker pull ${imageRepo}:latest\``,
    `- Standalone \`compose.yaml\` for \`${tagName}\`: ${composeRawUrl}`,
    "```bash",
    `curl -fsSLO ${composeRawUrl}`,
    `STAR_HUB_IMAGE=${imageRepo}:${productVersion} docker compose up -d`,
    "```",
    "",
    "### Compatibility",
    `- \`@boringparts/star\`, \`@boringparts/star-hub\`, and \`${imageRepo}\` share synchronized version \`${productVersion}\` from the same verified commit and can be installed or upgraded independently.`,
    `- Within the \`${minorSeries}\` minor series, patch updates remain backwards compatible. For \`0.x\` cross-minor upgrades carrying breaking changes, follow the **Breaking Changes & Upgrade Order** guidance above before upgrading nodes or Hub instances.`,
  ].join("\n");
  sections.push(installSection);

  const provenanceLines = [
    "## Verified Artifacts & Provenance",
    "",
    `- **Git Commit SHA**: \`${gitCommitSha}\``,
    `- **Verification Batch ID**: \`${batchId}\``,
    `- **Node CLI & SDK (\`@boringparts/star@${productVersion}\`)**: \`${starPkg.sha512Integrity}\``,
    `- **Archive Query CLI (\`@boringparts/star-hub@${productVersion}\`)**: \`${starHubPkg.sha512Integrity}\``,
    `- **Hub Server Multi-Arch OCI Index (\`${imageRepo}:${productVersion}\`)**: \`${hubMultiArchDigest}\``,
    `- **Hub Server \`linux/amd64\`**: platformManifestDigest=\`${amd64.platformManifestDigest}\`, imageId=\`${amd64.imageId}\``,
    `- **Hub Server \`linux/arm64\`**: platformManifestDigest=\`${arm64.platformManifestDigest}\`, imageId=\`${arm64.imageId}\``,
    ...(composeSha256 !== undefined
      ? [`- **Standalone \`compose.yaml\` SHA-256**: \`${composeSha256}\``]
      : []),
  ].join("\n");
  sections.push(provenanceLines);

  const body = `${sections.join("\n\n")}\n`;
  if (INTERNAL_PACKAGE_LEAK_PATTERN.test(body)) {
    throw new ReleaseNotesError(
      "RELEASE_NOTES_INVALID",
      "Generated release notes unexpectedly retained an internal @star/* package identifier.",
    );
  }

  return {
    tagName,
    title,
    body,
    hasBreakingChanges,
    sharedChanges,
    componentChanges: {
      star: componentSpecificMap.get("star") ?? [],
      starHub: componentSpecificMap.get("starHub") ?? [],
      api: componentSpecificMap.get("api") ?? [],
    },
    ...(breakingDetails !== undefined ? { breakingDetails } : {}),
  };
}
