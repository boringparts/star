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

const UPDATED_DEPENDENCIES_HEADER_PATTERN =
  /^(?:(?:\[`?[0-9a-f]{7,40}`?\]\([^)]+\)|`?[0-9a-f]{7,40}`?):?\s+)?updated dependencies(?:\s+\[[^\]]+\])?\s*:?\s*$/iu;

const PURE_DEPENDENCY_BUMP_LINE_PATTERN =
  /^(?:updated dependencies(?:\s+\[[^\]]+\])?\s*:?|@star\/[A-Za-z0-9._-]+@(?:workspace:\*|\d+\.\d+\.\d+(?:[-+][^\s]+)?)|(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+@workspace:\*)\s*$/iu;

const INTERNAL_PACKAGE_LEAK_PATTERN = /@star\/[A-Za-z0-9._-]+/iu;

const EXPLICIT_UPPERCASE_BREAKING_COLON_PATTERN =
  /(?:\bBREAKING(?:[\s_-]+CHANGES?)?(?:\s*(?:\*\*|__))?\s*:|(?:\[|\()BREAKING(?:\]|\)))/u;

const EXPLICIT_UPPERCASE_BREAKING_CHANGE_PATTERN =
  /\bBREAKING[\s_-]+CHANGES?\b/u;

const NEGATED_UPPERCASE_BREAKING_CHANGE_PATTERN =
  /\b(?:(?:NO|NOT(?:\s+A)?|WITHOUT)\s+|NON[-\s]?)BREAKING[\s_-]+CHANGES?\b/gu;

const CONVENTIONAL_BREAKING_PREFIX_PATTERN =
  /^(?:\*\*|__)?[a-z][a-z0-9_-]*(?:\([^()\r\n]+\))?!\s*:/iu;

const EXPLICIT_LINE_START_BREAKING_PATTERN =
  /^(?:\*\*|__)?(?:breaking|incompatible)\s*:/iu;

const NEGATED_BREAKING_PHRASE_PATTERN =
  /\b(?:(?:no|not(?:\s+a)?|without)\s+|non[-\s]?)(?:backwards?[-\s]+incompatible|breaking|incompatible)(?:\s+changes?)?\b/giu;

const BREAKING_PHRASE_PATTERN =
  /\bbreaking[\s_-]+changes?\b|\bincompatible\s+(?:with|changes?|upgrades?|schema|protocol|format|api|release|version|minor|archive)\b|\bbackwards?[-\s]+incompatible\b|\b(?:not|no\s+longer)\s+backwards?[-\s]+compatible\b/iu;

const NEGATED_HEADING_PATTERN =
  /\b(?:(?:no|not(?:\s+a)?|without)\s+|non[-\s]?)(?:breaking|incompatible)\b/iu;

const MIGRATION_FIELD_LINE_PATTERN =
  /^\s*(?:[-*]\s+)?(?:\*\*|__)?(impact|upgrade\s+order|migration(?:\s+(?:guidance|steps|requirements))?)(?::\s*(?:\*\*|__)|(?:\*\*|__)?\s*:)\s*(.*)$/iu;

const MIGRATION_SUBHEADING_PATTERN =
  /^#{3,4}\s+(impact|upgrade\s+order|migration(?:\s+(?:guidance|steps|requirements))?)\s*:?\s*$/iu;

type CodeFenceState = {
  readonly char: "`" | "~";
  readonly length: number;
};

type BufferedBulletLine = {
  readonly text: string;
  readonly inFence: boolean;
};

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
          .map((line) => line.trimEnd())
          .join("\n")
          .trim();
  return joined.length > 0 ? joined : undefined;
}

function sanitizePublicText(text: string): string {
  // Map internal API package references (including backticked forms and version suffixes)
  // to the public container product label while leaving subpath/internal names untouched.
  return text
    .replace(/`@star\/api(?:@[^\s`/]+)?`/gu, PUBLIC_API_LABEL)
    .replace(
      /@star\/api(?:@[^\s,;:.)\]'"!?/]+)?(?=$|[\s,;:.)\]'"!?])/gu,
      PUBLIC_API_LABEL,
    );
}

function formatFallbackInternalPackageLabel(packageName: string): string {
  if (packageName === "protocol") {
    return "internal protocol";
  }
  if (packageName === "tooling-config") {
    return "internal tooling";
  }
  if (packageName === "e2e") {
    return "internal end-to-end tests";
  }
  if (packageName.startsWith("api/")) {
    return `Hub Server (${packageName.slice("api/".length)})`;
  }
  if (packageName.startsWith("api-")) {
    return `internal Hub Server (${packageName.slice("api-".length)})`;
  }
  return `internal ${packageName.replace(/\//gu, " ")}`;
}

function sanitizePublicChangelogText(text: string): string {
  // Map `@star/api` to the public container label first, then replace any remaining
  // internal `@star/*` workspace identifiers so user-authored bullets never leak them.
  return sanitizePublicText(text)
    .replace(
      /`@star\/([A-Za-z0-9._/-]+?)(?:@[^\s`]+)?`/gu,
      (_match, packageName: string) =>
        formatFallbackInternalPackageLabel(packageName),
    )
    .replace(
      /@star\/([A-Za-z0-9._/-]+?)(?:@[^\s,;:.)\]'"!?]+)?(?=$|[\s,;:.)\]'"!?])/gu,
      (_match, packageName: string) =>
        formatFallbackInternalPackageLabel(packageName),
    );
}

function matchFenceOpen(line: string): CodeFenceState | undefined {
  const match = /^\s*(`{3,}|~{3,})(.*)$/u.exec(line);
  if (match === null) {
    return undefined;
  }
  const marker = match[1]!;
  const char: "`" | "~" = marker[0] === "~" ? "~" : "`";
  const info = match[2]!;
  // Per CommonMark, backtick fence info strings cannot contain backticks (inline code spans).
  if (char === "`" && info.includes("`")) {
    return undefined;
  }
  return { char, length: marker.length };
}

function isFenceClose(line: string, fence: CodeFenceState): boolean {
  const match = /^\s*(`{3,}|~{3,})\s*$/u.exec(line);
  if (match === null) {
    return false;
  }
  const marker = match[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function stripCommitPrefix(text: string): string {
  return text.replace(
    /^(?:\[`?[0-9a-f]{7,40}`?\]\([^)]+\)|`?[0-9a-f]{7,40}`?):\s+/iu,
    "",
  );
}

function extractNonFencedLines(text: string): string[] {
  const nonFenced: string[] = [];
  let activeFence: CodeFenceState | undefined;
  for (const line of text.split(/\r?\n/u)) {
    if (activeFence !== undefined) {
      if (isFenceClose(line, activeFence)) {
        activeFence = undefined;
      }
      continue;
    }
    const opened = matchFenceOpen(line);
    if (opened !== undefined) {
      activeFence = opened;
      continue;
    }
    nonFenced.push(line);
  }
  return nonFenced;
}

function isUpdatedDependenciesHeader(rawWithoutBullet: string): boolean {
  return UPDATED_DEPENDENCIES_HEADER_PATTERN.test(rawWithoutBullet.trim());
}

function isNoChangesPlaceholder(rawWithoutBullet: string): boolean {
  return /^no changes in this release\.?$/iu.test(
    stripCommitPrefix(rawWithoutBullet).trim(),
  );
}

function isPureDependencyBumpLine(rawLine: string): boolean {
  const withoutBullet = rawLine
    .trim()
    .replace(/^[-*]\s+/u, "")
    .trim();
  if (withoutBullet.length === 0) {
    return false;
  }
  return (
    isNoChangesPlaceholder(withoutBullet) ||
    PURE_DEPENDENCY_BUMP_LINE_PATTERN.test(withoutBullet)
  );
}

function isBreakingSignal(text: string): boolean {
  const nonFencedLines = extractNonFencedLines(text);
  if (nonFencedLines.length === 0) {
    return false;
  }

  for (const rawLine of nonFencedLines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (EXPLICIT_UPPERCASE_BREAKING_COLON_PATTERN.test(trimmed)) {
      return true;
    }
    const strippedUpper = trimmed.replace(
      NEGATED_UPPERCASE_BREAKING_CHANGE_PATTERN,
      " ",
    );
    if (EXPLICIT_UPPERCASE_BREAKING_CHANGE_PATTERN.test(strippedUpper)) {
      return true;
    }

    const withoutPrefix = stripCommitPrefix(
      trimmed.replace(/^[-*]\s+/u, "").trim(),
    );
    if (
      CONVENTIONAL_BREAKING_PREFIX_PATTERN.test(withoutPrefix) ||
      EXPLICIT_LINE_START_BREAKING_PATTERN.test(withoutPrefix)
    ) {
      return true;
    }
  }

  // Only suppress phrase-level breaking wording when explicit strong markers above are absent.
  const withoutNegations = nonFencedLines
    .join("\n")
    .replace(NEGATED_BREAKING_PHRASE_PATTERN, " ");
  return BREAKING_PHRASE_PATTERN.test(withoutNegations);
}

function normalizeDeduplicationKey(bulletText: string): string {
  // Strip optional leading commit prefix such as `abc1234:` or `[abc1234](...):`
  // so identical changesets deduplicate cleanly across components.
  return stripCommitPrefix(bulletText).replace(/\s+/gu, " ").trim();
}

function extractVersionSection(
  markdown: string,
  productVersion: string,
): string | undefined {
  const lines = markdown.split(/\r?\n/u);
  let capturing = false;
  let activeFence: CodeFenceState | undefined;
  const captured: string[] = [];

  for (const line of lines) {
    if (activeFence !== undefined) {
      if (isFenceClose(line, activeFence)) {
        activeFence = undefined;
      }
      if (capturing) {
        captured.push(line);
      }
      continue;
    }

    const openedFence = matchFenceOpen(line);
    if (openedFence !== undefined) {
      activeFence = openedFence;
      if (capturing) {
        captured.push(line);
      }
      continue;
    }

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

function dedentBulletLine(line: string, indentWidth: number): string {
  if (line.startsWith("\t")) {
    return line.slice(1).trimEnd();
  }
  const leadingSpaces = /^ */u.exec(line)![0].length;
  const stripCount = Math.min(leadingSpaces, indentWidth);
  return line.slice(stripCount).trimEnd();
}

function trimBlankLineArray(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim().length === 0) {
    start += 1;
  }
  while (end > start && lines[end - 1]!.trim().length === 0) {
    end -= 1;
  }
  return lines.slice(start, end);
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
  let activeFence: CodeFenceState | undefined;
  let hasBreaking = false;

  let activeBulletLines: BufferedBulletLine[] | undefined;
  let activeBulletIndentWidth = 2;
  let activeBulletBreaking = false;
  let activeStandaloneFenceLines: string[] | undefined;
  let activeStandaloneFenceBreaking = false;

  const guidanceTarget = (
    kind: "impact" | "upgradeOrder" | "migration",
  ): string[] => {
    if (kind === "impact") {
      return impactLines;
    }
    if (kind === "upgradeOrder") {
      return upgradeOrderLines;
    }
    return migrationLines;
  };

  const appendGuidanceLine = (
    kind: "impact" | "upgradeOrder" | "migration",
    line: string,
    options?: { readonly inFence?: boolean },
  ): void => {
    const bucket = guidanceTarget(kind);
    if (options?.inFence === true) {
      bucket.push(sanitizePublicChangelogText(line).trimEnd());
      return;
    }
    if (line.trim().length === 0) {
      if (bucket.length > 0 && bucket[bucket.length - 1] !== "") {
        bucket.push("");
      }
      return;
    }
    if (isPureDependencyBumpLine(line)) {
      return;
    }
    bucket.push(sanitizePublicChangelogText(line).trimEnd());
  };

  const findNextNonBlankLine = (fromIndex: number): string | undefined => {
    for (let i = fromIndex + 1; i < lines.length; i += 1) {
      const candidate = lines[i]!;
      if (candidate.trim().length > 0) {
        return candidate;
      }
    }
    return undefined;
  };

  const flushStandaloneFence = (): void => {
    if (activeStandaloneFenceLines === undefined) {
      return;
    }
    const rawCombinedText = activeStandaloneFenceLines
      .map((line) => line.trimEnd())
      .join("\n");
    const combinedText = activeStandaloneFenceLines
      .map((line) => sanitizePublicChangelogText(line).trimEnd())
      .join("\n");
    activeStandaloneFenceLines = undefined;
    const isBreakingItem =
      activeStandaloneFenceBreaking || isBreakingSignal(rawCombinedText);
    activeStandaloneFenceBreaking = false;
    if (isBreakingItem) {
      hasBreaking = true;
    }
    entries.push({
      key: normalizeDeduplicationKey(combinedText),
      text: combinedText,
      breaking: isBreakingItem,
    });
  };

  const flushActiveBullet = (): void => {
    if (activeBulletLines === undefined) {
      return;
    }
    const bufferedLines = activeBulletLines;
    const indentWidth = activeBulletIndentWidth;
    activeBulletLines = undefined;
    activeBulletIndentWidth = 2;
    const bulletFlaggedBreaking = activeBulletBreaking;
    activeBulletBreaking = false;

    if (bufferedLines.length === 0) {
      return;
    }

    const rawFirstLine = bufferedLines[0]!.text.replace(/^[-*]\s+/u, "").trim();
    if (rawFirstLine.length === 0) {
      return;
    }

    const rawRestLines = bufferedLines
      .slice(1)
      .map((item) =>
        item.inFence
          ? item.text.trimEnd()
          : dedentBulletLine(item.text, indentWidth),
      );
    const rawCombinedText =
      rawRestLines.length > 0
        ? `${rawFirstLine}\n${rawRestLines.join("\n")}`
        : rawFirstLine;
    // Evaluate breaking status on the raw bullet block before dropping pure
    // dependency-bump sub-bullets or sanitizing internal `@star/*` names.
    const isBreakingItem =
      bulletFlaggedBreaking || isBreakingSignal(rawCombinedText);

    if (!isBreakingItem && isPureDependencyBumpLine(rawFirstLine)) {
      return;
    }

    const firstLine = sanitizePublicChangelogText(rawFirstLine).trim();
    if (firstLine.length === 0) {
      return;
    }

    const normalizedRest: string[] = [];
    for (const item of bufferedLines.slice(1)) {
      if (!item.inFence && isPureDependencyBumpLine(item.text)) {
        continue;
      }
      const dedented = dedentBulletLine(item.text, indentWidth);
      if (!item.inFence && dedented.length === 0) {
        if (
          normalizedRest.length === 0 ||
          normalizedRest[normalizedRest.length - 1] !== ""
        ) {
          normalizedRest.push("");
        }
      } else {
        normalizedRest.push(sanitizePublicChangelogText(dedented));
      }
    }
    while (
      normalizedRest.length > 0 &&
      normalizedRest[normalizedRest.length - 1] === ""
    ) {
      normalizedRest.pop();
    }

    const combinedText =
      normalizedRest.length > 0
        ? `${firstLine}\n${normalizedRest.join("\n")}`
        : firstLine;
    if (isBreakingItem) {
      hasBreaking = true;
    }
    entries.push({
      key: normalizeDeduplicationKey(combinedText),
      text: combinedText,
      breaking: isBreakingItem,
    });
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const rawLine = lines[lineIndex]!;
    const trimmed = rawLine.trim();

    if (activeFence !== undefined) {
      if (isFenceClose(rawLine, activeFence)) {
        activeFence = undefined;
      }
      if (currentGuidanceHeading !== undefined) {
        appendGuidanceLine(currentGuidanceHeading, rawLine, { inFence: true });
      } else if (activeGuidanceField !== undefined) {
        appendGuidanceLine(
          activeGuidanceField,
          dedentBulletLine(rawLine, activeBulletIndentWidth),
          { inFence: true },
        );
      } else if (skipUpdatedDependenciesBlock) {
        // Skip code blocks inside ignored dependency-bump blocks.
      } else if (activeBulletLines !== undefined) {
        activeBulletLines.push({ text: rawLine, inFence: true });
      } else if (activeStandaloneFenceLines !== undefined) {
        activeStandaloneFenceLines.push(rawLine);
        if (activeFence === undefined) {
          flushStandaloneFence();
        }
      }
      continue;
    }

    const openedFence = matchFenceOpen(rawLine);
    if (openedFence !== undefined) {
      activeFence = openedFence;
      if (currentGuidanceHeading !== undefined) {
        appendGuidanceLine(currentGuidanceHeading, rawLine, { inFence: true });
      } else if (activeGuidanceField !== undefined) {
        appendGuidanceLine(
          activeGuidanceField,
          dedentBulletLine(rawLine, activeBulletIndentWidth),
          { inFence: true },
        );
      } else if (skipUpdatedDependenciesBlock) {
        // Skip code blocks inside ignored dependency-bump blocks.
      } else if (activeBulletLines !== undefined) {
        activeBulletLines.push({ text: rawLine, inFence: true });
      } else {
        activeStandaloneFenceLines = [rawLine];
        activeStandaloneFenceBreaking =
          currentSectionKind === "major" || currentSectionKind === "breaking";
      }
      continue;
    }

    const guidanceSubheading = MIGRATION_SUBHEADING_PATTERN.exec(trimmed);
    if (guidanceSubheading !== null) {
      flushActiveBullet();
      flushStandaloneFence();
      skipUpdatedDependenciesBlock = false;
      activeGuidanceField = undefined;
      currentGuidanceHeading = classifyGuidanceField(guidanceSubheading[1]!);
      continue;
    }

    const h3Match = /^###(?!#)\s+(.+?)\s*$/u.exec(trimmed);
    if (h3Match !== null) {
      flushActiveBullet();
      flushStandaloneFence();
      skipUpdatedDependenciesBlock = false;
      currentGuidanceHeading = undefined;
      activeGuidanceField = undefined;
      const sub = h3Match[1]!.trim().toLowerCase();
      if (sub.includes("major")) {
        currentSectionKind = "major";
      } else if (
        (sub.includes("breaking") || sub.includes("incompatible")) &&
        !NEGATED_HEADING_PATTERN.test(sub)
      ) {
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

    if (/^####(?!#)\s+/u.test(trimmed)) {
      flushActiveBullet();
      flushStandaloneFence();
      skipUpdatedDependenciesBlock = false;
      currentGuidanceHeading = undefined;
      activeGuidanceField = undefined;
      continue;
    }

    if (currentGuidanceHeading !== undefined) {
      appendGuidanceLine(currentGuidanceHeading, rawLine);
      continue;
    }

    const fieldMatch = MIGRATION_FIELD_LINE_PATTERN.exec(rawLine);
    if (fieldMatch !== null) {
      const targetField = classifyGuidanceField(fieldMatch[1]!);
      const inlineValue = fieldMatch[2]!.trim();
      activeGuidanceField = targetField;
      if (inlineValue.length > 0) {
        appendGuidanceLine(targetField, inlineValue);
      }
      continue;
    }

    const topLevelBulletMatch = /^([-*]\s+)/u.exec(rawLine);
    if (topLevelBulletMatch !== null) {
      flushActiveBullet();
      flushStandaloneFence();
      activeGuidanceField = undefined;
      const withoutMarker = rawLine
        .slice(topLevelBulletMatch[1]!.length)
        .trim();
      if (isUpdatedDependenciesHeader(withoutMarker)) {
        skipUpdatedDependenciesBlock = true;
        continue;
      }
      skipUpdatedDependenciesBlock = false;
      activeBulletIndentWidth = Math.max(2, topLevelBulletMatch[1]!.length);
      activeBulletLines = [{ text: rawLine, inFence: false }];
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

    if (activeGuidanceField !== undefined) {
      if (trimmed.length === 0) {
        const nextLine = findNextNonBlankLine(lineIndex);
        if (
          nextLine !== undefined &&
          /^(?: {2,}|\t)\S/u.test(nextLine) &&
          !MIGRATION_FIELD_LINE_PATTERN.test(nextLine) &&
          !/^\s{0,3}#{1,6}(?:\s|$)/u.test(nextLine)
        ) {
          appendGuidanceLine(activeGuidanceField, "");
          continue;
        }
        activeGuidanceField = undefined;
        flushActiveBullet();
        continue;
      }
      if (/^\s+\S/u.test(rawLine)) {
        appendGuidanceLine(
          activeGuidanceField,
          dedentBulletLine(rawLine, activeBulletIndentWidth),
        );
        continue;
      }
      activeGuidanceField = undefined;
    }

    if (activeBulletLines !== undefined) {
      if (trimmed.length === 0) {
        const nextLine = findNextNonBlankLine(lineIndex);
        if (
          nextLine !== undefined &&
          /^(?: {2,}|\t)\S/u.test(nextLine) &&
          !/^\s{0,3}#{1,6}(?:\s|$)/u.test(nextLine)
        ) {
          if (!MIGRATION_FIELD_LINE_PATTERN.test(nextLine)) {
            activeBulletLines.push({ text: "", inFence: false });
          }
          continue;
        }
        flushActiveBullet();
        activeGuidanceField = undefined;
        continue;
      }
      if (/^\s+/u.test(rawLine)) {
        activeBulletLines.push({ text: rawLine, inFence: false });
        if (isBreakingSignal(rawLine)) {
          activeBulletBreaking = true;
          hasBreaking = true;
        }
        continue;
      }
      flushActiveBullet();
      activeGuidanceField = undefined;
    }

    if (trimmed.length === 0) {
      continue;
    }
    const rawBreaking =
      currentSectionKind === "major" ||
      currentSectionKind === "breaking" ||
      isBreakingSignal(trimmed);
    if (
      !rawBreaking &&
      (isUpdatedDependenciesHeader(trimmed) ||
        isPureDependencyBumpLine(trimmed))
    ) {
      continue;
    }

    // Standalone paragraph text inside a release section.
    const sanitized = sanitizePublicChangelogText(trimmed);
    if (rawBreaking) {
      hasBreaking = true;
    }
    entries.push({
      key: normalizeDeduplicationKey(sanitized),
      text: sanitized,
      breaking: rawBreaking,
    });
  }

  flushActiveBullet();
  flushStandaloneFence();

  return {
    component,
    entries,
    hasBreaking,
    impactLines: trimBlankLineArray(impactLines),
    upgradeOrderLines: trimBlankLineArray(upgradeOrderLines),
    migrationLines: trimBlankLineArray(migrationLines),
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
    const block = lines.join("\n").trim();
    if (block.length > 0 && !seen.has(block)) {
      seen.add(block);
      collected.push(block);
    }
  }
  return collected.length > 0 ? collected.join("\n\n") : undefined;
}

function formatBullet(text: string): string {
  const lines = text.split("\n");
  if (lines.length === 1) {
    return `- ${lines[0]!}`;
  }
  return [
    `- ${lines[0]!}`,
    ...lines.slice(1).map((line) => (line.length === 0 ? "" : `  ${line}`)),
  ].join("\n");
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
  const upgradeGuidanceLocation =
    breakingDetails !== undefined
      ? "guidance above"
      : "guidance in the target release notes";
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
    "- Provide two distinct, non-empty bearer tokens (`STAR_HUB_INGEST_TOKEN` for node uploads and `STAR_HUB_READ_TOKEN` for read-only queries; Hub refuses to start if either is missing or identical):",
    "```bash",
    `curl -fsSLO ${composeRawUrl}`,
    'export STAR_HUB_INGEST_TOKEN="$(openssl rand -hex 24)"',
    'export STAR_HUB_READ_TOKEN="$(openssl rand -hex 24)"',
    `STAR_HUB_IMAGE=${imageRepo}:${productVersion} docker compose up -d`,
    "```",
    "",
    "### Compatibility",
    `- \`@boringparts/star\`, \`@boringparts/star-hub\`, and \`${imageRepo}\` share synchronized version \`${productVersion}\` from the same verified commit and can be installed or upgraded independently.`,
    `- Within the \`${minorSeries}\` minor series, patch updates remain backwards compatible. For \`0.x\` cross-minor upgrades carrying breaking changes, follow the **Breaking Changes & Upgrade Order** ${upgradeGuidanceLocation} before upgrading nodes or Hub instances.`,
  ].join("\n");
  sections.push(installSection);

  const provenanceLines = [
    "## Verified Artifacts & Provenance",
    "",
    `- **Git Commit SHA**: \`${gitCommitSha}\``,
    `- **Release Batch**: \`${batchId}\``,
    `- **Node CLI & SDK (\`@boringparts/star@${productVersion}\`)**: \`${starPkg.sha512Integrity}\``,
    `- **Archive Query CLI (\`@boringparts/star-hub@${productVersion}\`)**: \`${starHubPkg.sha512Integrity}\``,
    `- **Hub Server Multi-Arch OCI Index (\`${imageRepo}:${productVersion}\`)**: \`${hubMultiArchDigest}\``,
    `- **Hub Server \`linux/amd64\`**: Manifest Digest \`${amd64.platformManifestDigest}\`, Image ID \`${amd64.imageId}\``,
    `- **Hub Server \`linux/arm64\`**: Manifest Digest \`${arm64.platformManifestDigest}\`, Image ID \`${arm64.imageId}\``,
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
