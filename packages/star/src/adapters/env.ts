import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

import { stripParentAgentPollution } from "../shared/env.ts";
import { resolveExistingDirectory, resolveStarPaths } from "../shared/paths.ts";

/**
 * Selects a durable working directory outside transient session worktrees
 * for spawning shared pooled harness worker processes.
 */
export function resolvePooledWorkerCwd(
  daemonEnv: Readonly<Record<string, string | undefined>>,
  fallbackCwd: string,
): string {
  const { stateDir } = resolveStarPaths(daemonEnv, homedir());
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    // Fallback candidates below handle unwritable state paths.
  }
  for (const candidate of [
    stateDir,
    daemonEnv.HOME,
    homedir(),
    tmpdir(),
    fallbackCwd,
  ]) {
    if (candidate === undefined) {
      continue;
    }
    const resolved = resolveExistingDirectory(candidate);
    if (resolved !== undefined) {
      return resolved;
    }
  }
  return fallbackCwd;
}

/**
 * Builds the child environment for any managed harness subprocess strictly from
 * `daemon`'s own environment, stripping parent-agent markers, any inherited
 * `STAR_MANAGED_*` credentials, and Hub tokens/URLs while injecting `STAR_MANAGED=1`
 * plus optional freshly issued worker/session credentials.
 */
export function buildManagedHarnessEnv(
  daemonEnv: Readonly<Record<string, string | undefined>>,
  managedEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const cleaned = stripParentAgentPollution(daemonEnv);
  delete cleaned.STAR_HUB_INGEST_URL;
  delete cleaned.STAR_HUB_INGEST_TOKEN;
  delete cleaned.STAR_HUB_READ_URL;
  delete cleaned.STAR_HUB_READ_TOKEN;
  for (const key of Object.keys(cleaned)) {
    if (key.startsWith("STAR_HUB_") || key.startsWith("STAR_MANAGED_")) {
      delete cleaned[key];
    }
  }
  if (managedEnv !== undefined) {
    for (const [key, value] of Object.entries(managedEnv)) {
      if (value !== undefined) {
        cleaned[key] = value;
      }
    }
  }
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
