import { accessSync, constants as fsConstants, statSync } from "node:fs";
import path from "node:path";

import { stripParentAgentPollution } from "../shared/env.ts";

/**
 * Builds the child environment for any managed harness subprocess strictly from
 * `daemon`'s own environment, stripping parent-agent markers and injecting `STAR_MANAGED=1`.
 */
export function buildManagedHarnessEnv(
  daemonEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const cleaned = stripParentAgentPollution(daemonEnv);
  cleaned.STAR_MANAGED = "1";
  return cleaned;
}

function isExecutableFile(
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  try {
    const stat = statSync(candidate);
    if (!stat.isFile()) {
      return false;
    }
    if (platform === "win32") {
      return true;
    }
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a command name or explicit path against `PATH` without invoking a shell.
 */
export function resolveExecutableOnPath(
  command: string,
  pathEnv: string | undefined,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    const resolved = path.resolve(command);
    return isExecutableFile(resolved, platform) ? resolved : undefined;
  }

  if (pathEnv === undefined || pathEnv.trim().length === 0) {
    return undefined;
  }

  const dirs = pathEnv.split(path.delimiter).filter((d) => d.length > 0);
  const exts =
    platform === "win32" ? ["", ".exe", ".cmd", ".bat", ".com"] : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return undefined;
}
