import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  knownHarnessValues,
  type CatalogModel,
  type HarnessHealth,
  type RawCatalog,
} from "@star/protocol";

import { throwIfAborted } from "../shared/abort.ts";
import { buildManagedHarnessEnv, resolveExecutableOnPath } from "./env.ts";
import type { HarnessAdapter, HarnessProbeOutcome } from "./types.ts";

const execFileAsync = promisify(execFile);

async function probeCliBinaryVersion(
  harness: string,
  daemonEnv: Readonly<Record<string, string | undefined>>,
  signal?: AbortSignal,
): Promise<HarnessHealth> {
  throwIfAborted(signal);
  const observedAt = new Date().toISOString();
  const executable = resolveExecutableOnPath(harness, daemonEnv.PATH);
  if (executable === undefined) {
    return {
      harness,
      status: "not_found",
      command: harness,
      message: `Command '${harness}' not found on daemon PATH.`,
      observedAt,
    };
  }

  try {
    const { stdout } = await execFileAsync(executable, ["--version"], {
      env: buildManagedHarnessEnv(daemonEnv),
      encoding: "utf8",
      timeout: 2500,
      ...(signal !== undefined ? { signal } : {}),
    });
    const version = stdout.trim().split(/\r?\n/u)[0]?.trim();
    return {
      harness,
      status: "protocol_error",
      command: executable,
      ...(version !== undefined && version.length > 0 ? { version } : {}),
      message: `Adapter for '${harness}' is not wired in this build.`,
      observedAt,
    };
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    return {
      harness,
      status: "spawn_failed",
      command: executable,
      message: error instanceof Error ? error.message : String(error),
      observedAt,
    };
  }
}

/**
 * Probes a single harness (using its registered adapter when wired, or falling
 * back to CLI presence/version check for unimplemented known harnesses).
 */
export async function probeSingleHarness(options: {
  readonly harness: string;
  readonly cwd: string;
  readonly refresh?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly adapters: ReadonlyMap<string, HarnessAdapter>;
}): Promise<HarnessProbeOutcome | undefined> {
  throwIfAborted(options.signal);
  const registered = options.adapters.get(options.harness);
  if (registered !== undefined) {
    return await registered.probe(options.cwd, {
      ...(options.refresh !== undefined ? { refresh: options.refresh } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  }
  if ((knownHarnessValues as readonly string[]).includes(options.harness)) {
    return {
      health: await probeCliBinaryVersion(
        options.harness,
        options.daemonEnv,
        options.signal,
      ),
      models: [],
    };
  }
  return undefined;
}

/**
 * Discovers installed harnesses and model catalog strictly from the `daemon`'s
 * own process environment.
 */
export async function probeCatalog(options: {
  readonly nodeId: string;
  readonly cwd: string;
  readonly refresh?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly adapters: ReadonlyMap<string, HarnessAdapter>;
}): Promise<RawCatalog> {
  throwIfAborted(options.signal);
  const observedAt = new Date().toISOString();
  const harnessNames: string[] = [...knownHarnessValues];
  for (const extra of options.adapters.keys()) {
    if (!harnessNames.includes(extra)) {
      harnessNames.push(extra);
    }
  }

  const outcomes = await Promise.all(
    harnessNames.map((harness) =>
      probeSingleHarness({
        harness,
        cwd: options.cwd,
        refresh: options.refresh,
        signal: options.signal,
        daemonEnv: options.daemonEnv,
        adapters: options.adapters,
      }),
    ),
  );

  const harnesses: HarnessHealth[] = [];
  const models: CatalogModel[] = [];
  for (const outcome of outcomes) {
    if (outcome === undefined) {
      continue;
    }
    harnesses.push(outcome.health);
    models.push(...outcome.models);
  }

  return {
    nodeId: options.nodeId,
    observedAt,
    harnesses,
    models,
  };
}
