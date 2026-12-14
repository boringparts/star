import { isManagedSubagentEnv } from "@star/protocol";

export { isManagedSubagentEnv };

const exactPollutionKeys = new Set([
  "STAR_MANAGED",
  "STAR_SESSION_ID",
  "STAR_TURN_ID",
  "AGY_SUBAGENT_DEPTH",
  "AGY_SUBAGENT_ID",
  "AGY_SUBAGENT_ROLE",
  "CLAUDECODE",
  "CODEX_CI",
  "CODEX_THREAD_ID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_MANAGED_BY_NPM",
  "CODEX_MANAGED_BY_BUN",
  "OPENCODE",
  "OPENCODE_CLIENT",
  "OPENCODE_SESSION_ID",
  "MCODE_SUBAGENT_DEPTH",
  "MCODE_SESSION_ID",
  "GEMINI_CLI",
]);

const pollutionPrefixes = ["ANTIGRAVITY_", "CLAUDE_CODE_"];

function isPollutionKey(key: string): boolean {
  if (exactPollutionKeys.has(key)) {
    return true;
  }
  return pollutionPrefixes.some((prefix) => key.startsWith(prefix));
}

/**
 * Strips outer agent nesting/pollution markers while preserving user runtime
 * configuration (`PATH`, `HOME`, `XDG_*`, `CODEX_HOME`, `STAR_*`, etc.).
 */
export function stripParentAgentPollution(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isPollutionKey(key)) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

/** Reports whether the current caller environment marks a star-managed session. */
export function isManagedCallerEnv(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return isManagedSubagentEnv(env);
}

export type ResolvedArchiveConfig =
  | { readonly ok: true; readonly archiveMode: "local_only" }
  | {
      readonly ok: true;
      readonly archiveMode: "hub";
      readonly archiveHubUrl: string;
    }
  | {
      readonly ok: false;
      readonly code: "INVALID_HUB_URL";
      readonly message: string;
    };

/**
 * Resolves and validates node archive destination from `STAR_HUB_URL`.
 * Unset or empty selects `local_only`; non-empty values must be valid `http:` or `https:` URLs.
 */
export function resolveArchiveConfig(
  env: Readonly<Record<string, string | undefined>>,
): ResolvedArchiveConfig {
  const raw = env.STAR_HUB_URL;
  if (raw === undefined || raw === "") {
    return { ok: true, archiveMode: "local_only" };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message:
        "Invalid STAR_HUB_URL: expected an http:// or https:// URL, received whitespace only.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message: `Invalid STAR_HUB_URL '${trimmed}': expected a valid http:// or https:// URL.`,
    };
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname.length === 0
  ) {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message: `Invalid STAR_HUB_URL '${trimmed}': only http:// and https:// URLs with a hostname are supported.`,
    };
  }
  const normalizedPathname =
    parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/u, "");
  return {
    ok: true,
    archiveMode: "hub",
    archiveHubUrl: `${parsed.origin}${normalizedPathname}${parsed.search}`,
  };
}

/**
 * Parses a positive integer environment override with bounds checking.
 */
export function parsePositiveIntEnv(
  raw: string | undefined,
  fallback: number,
  min = 1,
): number {
  if (raw === undefined || raw.trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    return fallback;
  }
  return parsed;
}
