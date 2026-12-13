import { execFile } from "node:child_process";
import { promisify } from "node:util";

import {
  knownHarnessValues,
  type CatalogModel,
  type HarnessHealth,
  type RawCatalog,
} from "@star/protocol";

import { buildManagedHarnessEnv, resolveExecutableOnPath } from "./env.ts";
import type { FakeHarnessAdapter } from "./fake-harness.ts";

const execFileAsync = promisify(execFile);

async function probeCliBinaryVersion(
  harness: string,
  daemonEnv: Readonly<Record<string, string | undefined>>,
): Promise<HarnessHealth> {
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
 * Discovers installed harnesses and model catalog strictly from the `daemon`'s
 * own process environment.
 */
export async function probeCatalog(options: {
  readonly nodeId: string;
  readonly cwd: string;
  readonly daemonEnv: Readonly<Record<string, string | undefined>>;
  readonly fakeAdapter?: FakeHarnessAdapter;
}): Promise<RawCatalog> {
  const observedAt = new Date().toISOString();
  const harnesses: HarnessHealth[] = [];
  const models: CatalogModel[] = [];

  const knownProbes = await Promise.all(
    knownHarnessValues.map((harness) =>
      probeCliBinaryVersion(harness, options.daemonEnv),
    ),
  );
  harnesses.push(...knownProbes);

  if (options.fakeAdapter !== undefined) {
    const fakeOutcome = await options.fakeAdapter.probe(options.cwd);
    harnesses.push(fakeOutcome.health);
    models.push(...fakeOutcome.models);
  }

  return {
    nodeId: options.nodeId,
    observedAt,
    harnesses,
    models,
  };
}
