import {
  isManagedSubagentEnv,
  sha256Utf8Hex,
  type CallerArchiveIntent,
  type HubOutboxAuthState,
} from "@star/protocol";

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

export const MAX_INGEST_TOKEN_LENGTH = 4096;

const VALID_INGEST_TOKEN_RE = /^[\x21-\x7e]+$/u;

/** Reports whether `token` is a non-empty, bounded printable ASCII Header ByteString token (`0x21..0x7E`). */
export function isValidIngestToken(token: string): boolean {
  return (
    token.length > 0 &&
    token.length <= MAX_INGEST_TOKEN_LENGTH &&
    VALID_INGEST_TOKEN_RE.test(token)
  );
}

export type IngestTokenValidationResult =
  | { readonly ok: true; readonly token: string }
  | {
      readonly ok: false;
      readonly code: "INVALID_INGEST_TOKEN";
      readonly message: string;
    };

/**
 * Validates an ingest token without echoing raw token content or fragments.
 */
export function validateIngestToken(
  token: string,
): IngestTokenValidationResult {
  if (token.length === 0) {
    return {
      ok: false,
      code: "INVALID_INGEST_TOKEN",
      message: "Ingest token must not be empty.",
    };
  }
  if (token.length > MAX_INGEST_TOKEN_LENGTH) {
    return {
      ok: false,
      code: "INVALID_INGEST_TOKEN",
      message: `Ingest token must not exceed ${String(MAX_INGEST_TOKEN_LENGTH)} characters.`,
    };
  }
  if (!VALID_INGEST_TOKEN_RE.test(token)) {
    return {
      ok: false,
      code: "INVALID_INGEST_TOKEN",
      message:
        "Ingest token must be a single non-empty printable ASCII token (0x21-0x7E) without whitespace, newlines, or control characters.",
    };
  }
  return { ok: true, token };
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
      readonly code:
        | "INVALID_HUB_URL"
        | "INVALID_HUB_INGEST_TOKEN"
        | "INCOMPLETE_HUB_ENV_PAIR"
        | "HUB_READ_TOKEN_CANNOT_ARCHIVE"
        | "NODE_CONFIG_CORRUPT";
      readonly message: string;
    };

function formatInvalidEnvHubUrlMessage(normalizedMessage: string): string {
  return normalizedMessage.replace(/^Invalid Hub URL/u, "Invalid STAR_HUB_URL");
}

function formatInvalidEnvIngestTokenMessage(validationMessage: string): string {
  return `Invalid STAR_HUB_INGEST_TOKEN: ${validationMessage} Provide a single-line printable ASCII token, unset STAR_HUB_INGEST_TOKEN, or pass \`--local-only\`.`;
}

/**
 * Formats actionable guidance when `STAR_HUB_READ_TOKEN` is set without a valid ingest configuration.
 */
export function formatReadTokenCannotArchiveMessage(hubUrl?: string): string {
  if (hubUrl !== undefined) {
    return `STAR_HUB_READ_TOKEN is a read-only token for querying a Hub (\`star-hub\`) and cannot upload or archive sessions to ${hubUrl}. Set STAR_HUB_INGEST_TOKEN (or run \`star setup --hub-url ${hubUrl}\`), pass \`--hub-url <url>\` directly to \`star-hub\` query commands instead of setting archival env vars, or pass \`--local-only\`.`;
  }
  return "STAR_HUB_READ_TOKEN is a read-only token for querying a Hub (`star-hub`) and cannot enable session archiving without STAR_HUB_URL and STAR_HUB_INGEST_TOKEN. Pass `--hub-url <url>` directly to `star-hub` query commands, configure archiving with STAR_HUB_INGEST_TOKEN or `star setup`, or pass `--local-only`.";
}

/**
 * Resolves and validates node archive destination from `STAR_HUB_URL`, `STAR_HUB_INGEST_TOKEN`,
 * and `STAR_HUB_READ_TOKEN`. Unset archival env vars select `local_only`; setting URL or ingest
 * token requires its pair in the same environment, and read-only tokens cannot archive.
 */
export function resolveArchiveConfig(
  env: Readonly<Record<string, string | undefined>>,
): ResolvedArchiveConfig {
  const raw = env.STAR_HUB_URL;
  const hubUrlPresent = raw !== undefined && raw !== "";
  const rawIngestToken = env.STAR_HUB_INGEST_TOKEN;
  const ingestTokenPresent =
    rawIngestToken !== undefined && rawIngestToken !== "";
  const readTokenPresent = (env.STAR_HUB_READ_TOKEN?.trim() ?? "").length > 0;

  let normalizedHubUrl: string | undefined;
  if (hubUrlPresent) {
    const normalized = normalizeHubUrl(raw);
    if (!normalized.ok) {
      return {
        ok: false,
        code: normalized.code,
        message: formatInvalidEnvHubUrlMessage(normalized.message),
      };
    }
    normalizedHubUrl = normalized.hubUrl;
  }

  if (ingestTokenPresent) {
    const tokenCheck = validateIngestToken(rawIngestToken);
    if (!tokenCheck.ok) {
      return {
        ok: false,
        code: "INVALID_HUB_INGEST_TOKEN",
        message: formatInvalidEnvIngestTokenMessage(tokenCheck.message),
      };
    }
  }

  if (normalizedHubUrl === undefined) {
    if (ingestTokenPresent) {
      return {
        ok: false,
        code: "INCOMPLETE_HUB_ENV_PAIR",
        message:
          "Incomplete Hub environment configuration: STAR_HUB_INGEST_TOKEN is set without STAR_HUB_URL. Provide both STAR_HUB_URL and STAR_HUB_INGEST_TOKEN, unset STAR_HUB_INGEST_TOKEN (or run `star setup`), or pass `--local-only`.",
      };
    }
    if (readTokenPresent) {
      return {
        ok: false,
        code: "HUB_READ_TOKEN_CANNOT_ARCHIVE",
        message: formatReadTokenCannotArchiveMessage(),
      };
    }
    return { ok: true, archiveMode: "local_only" };
  }

  if (!ingestTokenPresent) {
    if (readTokenPresent) {
      return {
        ok: false,
        code: "HUB_READ_TOKEN_CANNOT_ARCHIVE",
        message: formatReadTokenCannotArchiveMessage(normalizedHubUrl),
      };
    }
    return {
      ok: false,
      code: "INCOMPLETE_HUB_ENV_PAIR",
      message: `Incomplete Hub environment configuration: STAR_HUB_URL (${normalizedHubUrl}) is set without STAR_HUB_INGEST_TOKEN. Provide both STAR_HUB_URL and STAR_HUB_INGEST_TOKEN (never mix env URL with saved disk tokens), unset STAR_HUB_URL (or run \`star setup\`), or pass \`--local-only\`.`,
    };
  }
  return {
    ok: true,
    archiveMode: "hub",
    archiveHubUrl: normalizedHubUrl,
  };
}

/**
 * Summarizes caller Hub environment variables without ever leaking plaintext tokens or URL secrets.
 */
export function buildCallerArchiveIntent(
  env: Readonly<Record<string, string | undefined>>,
): CallerArchiveIntent {
  const rawUrl = env.STAR_HUB_URL;
  const hubUrlPresent = rawUrl !== undefined && rawUrl !== "";
  let hubUrl: string | undefined;
  let hubUrlError: string | undefined;
  if (hubUrlPresent) {
    const normalized = normalizeHubUrl(rawUrl);
    if (normalized.ok) {
      hubUrl = normalized.hubUrl;
    } else {
      // Replace invalid URL strings with a non-secret marker so credentials
      // or query tokens never cross local IPC or appear in logs.
      hubUrl = "<invalid>";
      hubUrlError = formatInvalidEnvHubUrlMessage(normalized.message);
    }
  }
  const rawIngestToken = env.STAR_HUB_INGEST_TOKEN;
  const ingestTokenPresent =
    rawIngestToken !== undefined && rawIngestToken !== "";
  let ingestTokenFingerprint: string | undefined;
  let ingestTokenError: string | undefined;
  if (ingestTokenPresent) {
    const tokenCheck = validateIngestToken(rawIngestToken);
    if (tokenCheck.ok) {
      ingestTokenFingerprint = sha256Utf8Hex(tokenCheck.token).slice(0, 16);
    } else {
      ingestTokenError = formatInvalidEnvIngestTokenMessage(tokenCheck.message);
    }
  }
  const readTokenPresent = (env.STAR_HUB_READ_TOKEN?.trim() ?? "").length > 0;

  return {
    hubUrlPresent,
    ...(hubUrl !== undefined ? { hubUrl } : {}),
    ...(hubUrlError !== undefined ? { hubUrlError } : {}),
    ingestTokenPresent,
    ...(ingestTokenFingerprint !== undefined ? { ingestTokenFingerprint } : {}),
    ...(ingestTokenError !== undefined ? { ingestTokenError } : {}),
    readTokenPresent,
  };
}
