import assert from "node:assert/strict";
import { parseArgs } from "node:util";

import { pinnedHarnessVersions } from "./harness-versions.ts";

export type VerificationHarnessName = keyof typeof pinnedHarnessVersions;
export const ALL_VERIFICATION_HARNESSES: readonly VerificationHarnessName[] = [
  "codex",
  "opencode",
  "mcode",
  "agy",
];

interface VersionQuery {
  readonly harness: VerificationHarnessName;
  readonly source: string;
  readonly queriedAt: string;
}

export interface HarnessVersion extends VersionQuery {
  readonly version: string;
  readonly archiveUrl?: string;
  readonly sha512?: string;
}

export type HarnessVersionResult =
  | HarnessVersion
  | (VersionQuery & {
      readonly error: string;
      readonly version?: string;
      readonly actualVersion?: string;
    });

const agyChannel =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_amd64.json";
export function assertStableVersion(
  version: unknown,
): asserts version is string {
  if (
    typeof version !== "string" ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(version)
  ) {
    throw new Error(
      `Expected an exact stable version (x.y.z), got '${String(version)}'`,
    );
  }
}

export function parseHarnessSelection(
  mode: "setup" | "test" | "live",
  args: readonly string[] = process.argv.slice(2),
) {
  const { values } = parseArgs({
    args: [...args],
    options: {
      channel: { type: "string" },
      model: { type: "string" },
      harness: { type: "string" },
      version: { type: "string" },
      manifest: { type: "string" },
      "reuse-pinned": { type: "boolean" },
    },
  });
  const { channel, harness, version, manifest, model } = values;
  const selected = ALL_VERIFICATION_HARNESSES.filter(
    (name) => harness === undefined || harness === "all" || name === harness,
  );
  if (selected.length === 0)
    throw new Error(
      `--harness must be all or one of ${ALL_VERIFICATION_HARNESSES.join(", ")}`,
    );
  if (
    model !== undefined &&
    (mode !== "live" || selected.length !== 1 || model.trim() === "")
  )
    throw new Error(
      "--model requires a single live --harness and a native model identifier",
    );
  const reusePinned = values["reuse-pinned"] === true;
  if (channel !== undefined && channel !== "pinned" && channel !== "latest")
    throw new Error("Expected --channel pinned|latest");
  if (version !== undefined) {
    assertStableVersion(version);
    if (channel !== undefined || selected.length !== 1)
      throw new Error(
        "--version requires a single --harness and excludes --channel",
      );
  }
  if (
    manifest !== undefined &&
    (!manifest ||
      mode === "live" ||
      (mode === "test" && (channel !== undefined || harness !== undefined)))
  )
    throw new Error(
      "Expected a manifest path with no additional test selection",
    );
  if (reusePinned && (mode !== "test" || !manifest))
    throw new Error("--reuse-pinned requires a test manifest");
  return {
    selected,
    selection: version ?? channel ?? (mode === "live" ? "latest" : "pinned"),
    model,
    manifest,
    reusePinned,
  };
}

export async function resolveHarnessVersionResult(
  harness: VerificationHarnessName,
  selection: string,
): Promise<HarnessVersionResult> {
  const pin = pinnedHarnessVersions[harness];
  const source =
    selection === "latest"
      ? "npmPackage" in pin
        ? `https://registry.npmjs.org/${pin.npmPackage}/latest`
        : agyChannel
      : selection === "pinned"
        ? "harness-versions.ts"
        : "explicit";
  const query = { harness, source, queriedAt: new Date().toISOString() };
  try {
    if (selection !== "latest") {
      const version = selection === "pinned" ? pin.version : selection;
      assertStableVersion(version);
      return {
        ...query,
        version,
        ...("linuxAmd64ArchiveUrl" in pin && version === pin.version
          ? {
              archiveUrl: pin.linuxAmd64ArchiveUrl,
              sha512: pin.linuxAmd64Sha512,
            }
          : {}),
      };
    }

    const response = await fetch(source, {
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${source}`);
    const data: unknown = await response.json();
    if (typeof data !== "object" || data === null || !("version" in data))
      throw new Error("Missing stable version");
    const { version } = data;
    assertStableVersion(version);
    if ("npmPackage" in pin) {
      if (!("name" in data) || data.name !== pin.npmPackage)
        throw new Error(`Expected package ${pin.npmPackage}`);
      return { ...query, version };
    }
    const prefix = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-`;
    if (
      !("url" in data) ||
      typeof data.url !== "string" ||
      !data.url.startsWith(prefix) ||
      !/^\d+\/linux-x64\/cli_linux_x64\.tar\.gz$/u.test(
        data.url.slice(prefix.length),
      ) ||
      !("sha512" in data) ||
      typeof data.sha512 !== "string" ||
      !/^[\da-f]{128}$/iu.test(data.sha512)
    ) {
      throw new Error(
        "Missing or invalid agy linux/x64 archive URL or SHA-512",
      );
    }
    return {
      ...query,
      version,
      archiveUrl: data.url,
      sha512: data.sha512.toLowerCase(),
    };
  } catch (error) {
    return {
      ...query,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function resolveHarnessVersion(
  harness: VerificationHarnessName,
  selection: string,
): Promise<HarnessVersion> {
  const result = await resolveHarnessVersionResult(harness, selection);
  if ("error" in result)
    throw new Error(`${harness} (${result.source}): ${result.error}`);
  return result;
}

/** Setup can produce partial results. Release evidence must cover every harness. */
export function parseHarnessManifest(
  input: unknown,
  requireAll: boolean,
): HarnessVersionResult[] {
  assert(Array.isArray(input) && input.length > 0, "Missing harness manifest");
  const entries: HarnessVersionResult[] = [];
  for (const harness of ALL_VERIFICATION_HARNESSES) {
    const item: Record<string, unknown> | undefined = input.find(
      (entry) => entry?.harness === harness,
    );
    if (!item && !requireAll) continue;
    assert(
      item &&
        typeof item.source === "string" &&
        item.source.length > 0 &&
        typeof item.queriedAt === "string" &&
        Number.isFinite(Date.parse(item.queriedAt)) &&
        new Date(item.queriedAt).toISOString() === item.queriedAt,
      `Missing or invalid metadata for ${harness}`,
    );
    const { source, queriedAt, version } = item;
    if ("error" in item) {
      assert(
        typeof item.error === "string" && item.error.length > 0,
        `Invalid error for ${harness}`,
      );
      if (version !== undefined) assertStableVersion(version);
      entries.push({
        harness,
        source,
        queriedAt,
        error: item.error,
        ...(version ? { version } : {}),
        ...(typeof item.actualVersion === "string"
          ? { actualVersion: item.actualVersion }
          : {}),
      });
    } else {
      assertStableVersion(version);
      entries.push({ harness, source, queriedAt, version });
    }
  }
  assert.equal(
    input.length,
    entries.length,
    "Duplicate or unknown harness in manifest",
  );
  return entries;
}
