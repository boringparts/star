import { isManagedSubagentEnv, type HubOutboxAuthState } from "@star/protocol";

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

export type NormalizeHubUrlResult =
  | { readonly ok: true; readonly hubUrl: string }
  | {
      readonly ok: false;
      readonly code: "INVALID_HUB_URL";
      readonly message: string;
    };

/**
 * Validates and canonicalizes a Hub base URL: requires `http:` or `https:` with a host,
 * rejects embedded credentials, query strings, and hash fragments, and strips trailing slashes.
 */
export function normalizeHubUrl(raw: string): NormalizeHubUrlResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message:
        "Invalid Hub URL: expected an http:// or https:// URL, received empty input.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message: "Invalid Hub URL: expected a valid http:// or https:// URL.",
    };
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname.length === 0
  ) {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message:
        "Invalid Hub URL: only http:// and https:// URLs with a hostname are supported.",
    };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message:
        "Invalid Hub URL: Hub URL must not include embedded credentials.",
    };
  }
  if (
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    return {
      ok: false,
      code: "INVALID_HUB_URL",
      message:
        "Invalid Hub URL: Hub base URL must not include a query string or fragment.",
    };
  }
  const normalizedPathname =
    parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/u, "");
  return {
    ok: true,
    hubUrl: `${parsed.origin}${normalizedPathname}`,
  };
}

/** Formats the diagnostic error shown while outbox sync is paused for missing Hub credentials. */
export function formatMissingHubTokenError(hubUrl: string): string {
  return `Missing ingest token for hub '${hubUrl}'; outbox sync is paused until credentials are provided.`;
}

/**
 * Resolves effective Hub auth state and non-conflict sync error from persisted
 * `hub_sync_state`, runtime credential availability, and whether the target
 * still requires active authorization.
 */
export function resolveEffectiveHubAuthStatus(options: {
  readonly hubUrl: string;
  readonly storedAuthState: HubOutboxAuthState;
  readonly storedHubError: string | undefined;
  readonly authAvailable: boolean;
  readonly requiresAuth: boolean;
}): {
  readonly authState: HubOutboxAuthState;
  readonly hubError: string | undefined;
} {
  if (!options.authAvailable && options.requiresAuth) {
    return {
      authState: "missing_token",
      hubError: formatMissingHubTokenError(options.hubUrl),
    };
  }
  if (options.storedAuthState === "missing_token") {
    return {
      authState: "ok",
      hubError: undefined,
    };
  }
  return {
    authState: options.storedAuthState,
    hubError: options.storedHubError,
  };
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
  const normalized = normalizeHubUrl(raw);
  if (!normalized.ok) {
    return {
      ok: false,
      code: normalized.code,
      message: normalized.message.replace(
        /^Invalid Hub URL/u,
        "Invalid STAR_HUB_URL",
      ),
    };
  }
  return {
    ok: true,
    archiveMode: "hub",
    archiveHubUrl: normalized.hubUrl,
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
