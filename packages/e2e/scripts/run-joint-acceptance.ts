import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  platformToExpectedArch,
  writeJsonAtomic,
  type AcceptanceHubSpec,
  type AcceptanceInstalledPackageSpec,
  type HubVerifyPlatformMode,
  type VerifiedPublicAcceptanceInput,
} from "@star/tooling-config/hub-candidates";

import { runJointArtifactAcceptance } from "../test/support/joint-acceptance.ts";

type ParsedAcceptanceArgs =
  | {
      readonly ok: true;
      readonly inputPath: string;
      readonly outputPath: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Expected non-empty string for '${label}'.`);
  }
  return value;
}

function expectOptionalString(
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`Expected string for optional field '${label}'.`);
  }
  return value;
}

function parsePackageSpec(
  raw: unknown,
  label: string,
): AcceptanceInstalledPackageSpec {
  if (!isRecord(raw)) {
    throw new Error(`Expected object for '${label}'.`);
  }
  const sha512Integrity = expectOptionalString(
    raw.sha512Integrity,
    `${label}.sha512Integrity`,
  );
  return {
    binPath: expectNonEmptyString(raw.binPath, `${label}.binPath`),
    installDir: expectNonEmptyString(raw.installDir, `${label}.installDir`),
    version: expectNonEmptyString(raw.version, `${label}.version`),
    ...(sha512Integrity !== undefined ? { sha512Integrity } : {}),
  };
}

function parseHubSpec(raw: unknown, label: string): AcceptanceHubSpec {
  if (!isRecord(raw)) {
    throw new Error(`Expected object for '${label}'.`);
  }
  const platform = raw.platform;
  if (platform !== "linux/amd64" && platform !== "linux/arm64") {
    throw new Error(
      `Expected '${label}.platform' to be 'linux/amd64' or 'linux/arm64'.`,
    );
  }
  const expectedArch = platformToExpectedArch(platform).expectedNodeArch;
  if (raw.expectedNodeArch !== expectedArch) {
    throw new Error(
      `Expected '${label}.expectedNodeArch' to be '${expectedArch}' for platform '${platform}'.`,
    );
  }
  const ingestToken = expectOptionalString(
    raw.ingestToken,
    `${label}.ingestToken`,
  );
  const readToken = expectOptionalString(raw.readToken, `${label}.readToken`);
  return {
    imageRef: expectNonEmptyString(raw.imageRef, `${label}.imageRef`),
    platform,
    expectedNodeArch: expectedArch,
    imageId: expectNonEmptyString(raw.imageId, `${label}.imageId`),
    platformManifestDigest: expectNonEmptyString(
      raw.platformManifestDigest,
      `${label}.platformManifestDigest`,
    ),
    ...(ingestToken !== undefined ? { ingestToken } : {}),
    ...(readToken !== undefined ? { readToken } : {}),
  };
}

function parseVerifiedPublicAcceptanceInput(
  raw: unknown,
): VerifiedPublicAcceptanceInput {
  if (!isRecord(raw)) {
    throw new Error("Acceptance input JSON root must be an object.");
  }
  const platformMode = raw.platformMode;
  if (platformMode !== "native" && platformMode !== "dual") {
    throw new Error(
      "Expected 'platformMode' to be 'native' or 'dual' in acceptance input.",
    );
  }
  const multiArchIndexDigest = expectOptionalString(
    raw.multiArchIndexDigest,
    "multiArchIndexDigest",
  );
  let multiArchIndexByteLength: number | undefined;
  if (raw.multiArchIndexByteLength !== undefined) {
    if (
      typeof raw.multiArchIndexByteLength !== "number" ||
      !Number.isSafeInteger(raw.multiArchIndexByteLength) ||
      raw.multiArchIndexByteLength <= 0
    ) {
      throw new Error(
        "Expected positive safe integer for 'multiArchIndexByteLength'.",
      );
    }
    multiArchIndexByteLength = raw.multiArchIndexByteLength;
  }

  return {
    productVersion: expectNonEmptyString(raw.productVersion, "productVersion"),
    platformMode: platformMode satisfies HubVerifyPlatformMode,
    composePath: expectNonEmptyString(raw.composePath, "composePath"),
    star: parsePackageSpec(raw.star, "star"),
    starHub: parsePackageSpec(raw.starHub, "starHub"),
    hubA: parseHubSpec(raw.hubA, "hubA"),
    hubB: parseHubSpec(raw.hubB, "hubB"),
    ...(multiArchIndexDigest !== undefined ? { multiArchIndexDigest } : {}),
    ...(multiArchIndexByteLength !== undefined
      ? { multiArchIndexByteLength }
      : {}),
  };
}

function parseArgs(argv: readonly string[]): ParsedAcceptanceArgs {
  let inputPath: string | undefined;
  let outputPath: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--" && i === 0) {
      continue;
    }
    if (arg === "--input" || arg === "--output") {
      const value = argv[i + 1];
      if (
        value === undefined ||
        value.trim().length === 0 ||
        value.startsWith("--")
      ) {
        return { ok: false, message: `Missing value for ${arg}.` };
      }
      i += 1;
      if (arg === "--input") {
        inputPath = value;
      } else {
        outputPath = value;
      }
      continue;
    }
    return { ok: false, message: `Unknown argument: ${arg}` };
  }

  if (inputPath === undefined || outputPath === undefined) {
    return {
      ok: false,
      message: "Both --input <in.json> and --output <out.json> are required.",
    };
  }

  return {
    ok: true,
    inputPath: path.resolve(inputPath),
    outputPath: path.resolve(outputPath),
  };
}

async function runAcceptanceEntrypoint(
  argv: readonly string[],
): Promise<number> {
  const parsedArgs = parseArgs(argv);
  if (!parsedArgs.ok) {
    process.stderr.write(
      `${parsedArgs.message}\nUsage: node --conditions=source scripts/run-joint-acceptance.ts --input <in.json> --output <out.json>\n`,
    );
    return 2;
  }

  try {
    const rawJson = await readFile(parsedArgs.inputPath, "utf8");
    const parsedInput = parseVerifiedPublicAcceptanceInput(
      JSON.parse(rawJson) as unknown,
    );
    const result = await runJointArtifactAcceptance({
      ...parsedInput,
      kind: "verified-public",
    });
    await writeJsonAtomic(parsedArgs.outputPath, result);
    return 0;
  } catch (error) {
    process.stderr.write(
      `release:joint-acceptance failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    return 1;
  }
}

const mainFile = process.argv[1];
if (
  mainFile !== undefined &&
  pathToFileURL(path.resolve(mainFile)).href === import.meta.url
) {
  void runAcceptanceEntrypoint(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
