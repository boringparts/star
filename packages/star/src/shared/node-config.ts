import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname as getOsHostname } from "node:os";
import path from "node:path";

import { nodeIdSchema, type DaemonConfigSummary } from "@star/protocol";
import { z } from "zod";

import {
  normalizeHubUrl,
  resolveArchiveConfig,
  type NormalizedHubUrlResult,
} from "./env.ts";

export { normalizeHubUrl, type NormalizedHubUrlResult };

export const persistedHubCredentialSchema = z.strictObject({
  ingestToken: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type PersistedHubCredential = z.output<
  typeof persistedHubCredentialSchema
>;

export const persistedNodeConfigSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    nodeId: nodeIdSchema.optional(),
    defaultHubUrl: z.string().min(1).nullable(),
    hubs: z.record(z.string(), persistedHubCredentialSchema),
    updatedAt: z.string().min(1),
  })
  .superRefine((cfg, ctx) => {
    for (const url of Object.keys(cfg.hubs)) {
      const normalized = normalizeHubUrl(url);
      if (!normalized.ok) {
        ctx.addIssue({
          code: "custom",
          path: ["hubs", url],
          message: normalized.message,
        });
      } else if (normalized.url !== url) {
        ctx.addIssue({
          code: "custom",
          path: ["hubs", url],
          message: `Hub key '${url}' must be canonicalized as '${normalized.url}'.`,
        });
      }
    }
    if (cfg.defaultHubUrl !== null) {
      const normalized = normalizeHubUrl(cfg.defaultHubUrl);
      if (!normalized.ok) {
        ctx.addIssue({
          code: "custom",
          path: ["defaultHubUrl"],
          message: normalized.message,
        });
      } else {
        if (normalized.url !== cfg.defaultHubUrl) {
          ctx.addIssue({
            code: "custom",
            path: ["defaultHubUrl"],
            message: `defaultHubUrl '${cfg.defaultHubUrl}' must be canonicalized as '${normalized.url}'.`,
          });
        }
        const cred = cfg.hubs[cfg.defaultHubUrl];
        if (cred === undefined || cred.ingestToken.trim().length === 0) {
          ctx.addIssue({
            code: "custom",
            path: ["defaultHubUrl"],
            message: `defaultHubUrl '${cfg.defaultHubUrl}' requires a non-empty ingestToken in hubs.`,
          });
        }
      }
    }
  });
export type PersistedNodeConfig = z.output<typeof persistedNodeConfigSchema>;

export type NodeNameEnvValidation =
  | { readonly ok: true; readonly nodeName: string | undefined }
  | {
      readonly ok: false;
      readonly code: "INVALID_NODE_NAME";
      readonly message: string;
    };

/**
 * Validates optional `STAR_NODE_NAME` from caller/daemon environment.
 * Unset or empty `""` means unspecified; any non-empty value must satisfy `nodeIdSchema`.
 */
export function validateNodeNameEnv(
  env: Readonly<Record<string, string | undefined>>,
): NodeNameEnvValidation {
  const raw = env.STAR_NODE_NAME;
  if (raw === undefined || raw === "") {
    return { ok: true, nodeName: undefined };
  }
  const parsed = nodeIdSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_NODE_NAME",
      message: `Invalid STAR_NODE_NAME '${raw}': ${parsed.error.issues[0]?.message ?? "invalid node identifier."}`,
    };
  }
  return { ok: true, nodeName: parsed.data };
}

/**
 * Sanitizes a host name into a safe URL-safe node prefix (`[A-Za-z0-9._-]`,
 * falling back to `"node"` if empty).
 */
export function sanitizeHostnameForNodeId(hostname: string): string {
  const cleaned = hostname
    .trim()
    .replace(/[^A-Za-z0-9._-]+/gu, "-")
    .replace(/^[._-]+|[._-]+$/gu, "");
  return cleaned.length > 0 ? cleaned : "node";
}

/**
 * Generates an initial stable-format node identifier from the sanitized host name
 * plus 6 random hex characters, independent of any working directory.
 */
export function generateDefaultNodeId(hostname = getOsHostname()): string {
  const suffix = randomBytes(3).toString("hex");
  const maxPrefixLen = 128 - 1 - suffix.length;
  let prefix = sanitizeHostnameForNodeId(hostname).slice(0, maxPrefixLen);
  prefix = prefix.replace(/[._-]+$/gu, "");
  if (prefix.length === 0) {
    prefix = "node";
  }
  return `${prefix}-${suffix}`;
}

export function fingerprintToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex").slice(0, 16);
}

/**
 * Computes a secret-free digest over persisted config identity and archive settings
 * so pending manual edits can be detected without exposing tokens.
 */
export function computePersistedConfigDigest(
  config: PersistedNodeConfig,
): string {
  const hubFingerprints: Record<string, string> = {};
  for (const url of Object.keys(config.hubs).sort()) {
    const entry = config.hubs[url];
    if (entry !== undefined) {
      hubFingerprints[url] = fingerprintToken(entry.ingestToken);
    }
  }
  return createHash("sha256")
    .update(
      JSON.stringify({
        schemaVersion: config.schemaVersion,
        nodeId: config.nodeId ?? null,
        defaultHubUrl: config.defaultHubUrl,
        hubs: hubFingerprints,
      }),
      "utf8",
    )
    .digest("hex");
}

export type ReadNodeConfigResult =
  | { readonly kind: "missing"; readonly configPath: string }
  | {
      readonly kind: "ok";
      readonly configPath: string;
      readonly config: PersistedNodeConfig;
      readonly digest: string;
      readonly permissionsTooBroad: boolean;
    }
  | {
      readonly kind: "corrupt";
      readonly configPath: string;
      readonly error: string;
    };

/**
 * Passively reads and validates `${stateDirRealpath}/config.json` without creating
 * directories or files.
 */
export function readNodeConfig(stateDirRealpath: string): ReadNodeConfigResult {
  const configPath = path.join(stateDirRealpath, "config.json");
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? error.code
        : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "missing", configPath };
    }
    return {
      kind: "corrupt",
      configPath,
      error: `Failed reading node config '${configPath}': ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  let permissionsTooBroad = false;
  if (process.platform !== "win32") {
    try {
      const mode = statSync(configPath).mode;
      permissionsTooBroad = (mode & 0o077) !== 0;
    } catch {
      // Ignore stat race.
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch (error) {
    return {
      kind: "corrupt",
      configPath,
      error: `Invalid JSON in '${configPath}': ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const parsed = persistedNodeConfigSchema.safeParse(parsedJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where =
      issue !== undefined && issue.path.length > 0
        ? `${issue.path.join(".")}: `
        : "";
    return {
      kind: "corrupt",
      configPath,
      error: `Invalid node config in '${configPath}': ${where}${issue?.message ?? "schema validation failed."}`,
    };
  }

  return {
    kind: "ok",
    configPath,
    config: parsed.data,
    digest: computePersistedConfigDigest(parsed.data),
    permissionsTooBroad,
  };
}

/**
 * Atomically writes `${stateDirRealpath}/config.json` with `0o600` permissions.
 */
export function writeNodeConfigAtomic(
  stateDirRealpath: string,
  config: PersistedNodeConfig,
): { readonly configPath: string; readonly digest: string } {
  mkdirSync(stateDirRealpath, { recursive: true, mode: 0o700 });
  const configPath = path.join(stateDirRealpath, "config.json");
  const tempPath = path.join(
    stateDirRealpath,
    `.config.json.tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`,
  );
  const validated = persistedNodeConfigSchema.parse(config);
  const body = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    writeFileSync(tempPath, body, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      chmodSync(tempPath, 0o600);
    }
    renameSync(tempPath, configPath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
  return {
    configPath,
    digest: computePersistedConfigDigest(validated),
  };
}

/**
 * Mirrors the initialized `nodeId` into `${stateDirRealpath}/config.json` if missing
 * or unset, never overwriting an already-persisted `nodeId` or a corrupt file.
 */
export function ensurePersistedNodeId(
  stateDirRealpath: string,
  nodeId: string,
): ReadNodeConfigResult {
  const existing = readNodeConfig(stateDirRealpath);
  if (existing.kind === "corrupt") {
    return existing;
  }
  if (existing.kind === "ok") {
    if (existing.config.nodeId !== undefined) {
      return existing;
    }
    const updated: PersistedNodeConfig = {
      ...existing.config,
      nodeId,
      updatedAt: new Date().toISOString(),
    };
    writeNodeConfigAtomic(stateDirRealpath, updated);
    return readNodeConfig(stateDirRealpath);
  }

  const initial: PersistedNodeConfig = {
    schemaVersion: 1,
    nodeId,
    defaultHubUrl: null,
    hubs: {},
    updatedAt: new Date().toISOString(),
  };
  writeNodeConfigAtomic(stateDirRealpath, initial);
  return readNodeConfig(stateDirRealpath);
}

/**
 * Builds a secret-free summary of persisted + environment archive configuration
 * for `daemon status`.
 */
export function summarizeDaemonConfig(options: {
  readonly stateDirRealpath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly loadedDigest?: string;
}): DaemonConfigSummary {
  const disk = readNodeConfig(options.stateDirRealpath);
  const envArchive = resolveArchiveConfig(options.env);

  let archiveMode: "local_only" | "hub" = "local_only";
  let archiveHubUrl: string | undefined;
  let archiveConfigError: string | undefined;
  let effectiveSource: "persisted" | "ephemeral_env" | "none" = "none";

  if (disk.kind === "ok" && disk.config.defaultHubUrl !== null) {
    archiveMode = "hub";
    archiveHubUrl = disk.config.defaultHubUrl;
    effectiveSource = "persisted";
  } else if (!envArchive.ok) {
    archiveConfigError = envArchive.message;
  } else if (envArchive.archiveMode === "hub") {
    archiveMode = "hub";
    archiveHubUrl = envArchive.archiveHubUrl;
    effectiveSource = "ephemeral_env";
  }

  const hasPendingConfigChanges =
    options.loadedDigest !== undefined &&
    (disk.kind === "ok"
      ? disk.digest !== options.loadedDigest
      : disk.kind === "corrupt");

  return {
    configPath: disk.configPath,
    configState: disk.kind,
    ...(disk.kind === "corrupt" ? { configError: disk.error } : {}),
    archiveMode,
    ...(archiveHubUrl !== undefined ? { archiveHubUrl } : {}),
    ...(archiveConfigError !== undefined ? { archiveConfigError } : {}),
    effectiveSource,
    hasPendingConfigChanges,
  };
}
