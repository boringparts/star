import {
  isManagedSubagentEnv,
  sha256Utf8Hex,
  type CallerArchiveIntent,
  type HubOutboxAuthState,
} from "@star/protocol";

export { isManagedSubagentEnv };

export const MANAGED_CALLER_HEADER = "x-star-managed-caller";
export const MANAGED_TOKEN_HEADER = "x-star-managed-token";
export const MANAGED_WORKER_TOKEN_HEADER = "x-star-managed-worker-token";
export const MANAGED_NATIVE_SESSION_ID_HEADER =
  "x-star-managed-native-session-id";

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

const pollutionPrefixes = ["ANTIGRAVITY_", "CLAUDE_CODE_", "STAR_MANAGED_"];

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
  return inspectManagedCallerEnv(env).isManaged;
}

const nativeSessionEnvKeys = [
  "CODEX_THREAD_ID",
  "OPENCODE_SESSION_ID",
  "MCODE_SESSION_ID",
  "AGY_SESSION_ID",
] as const;

function readNonEmptyEnv(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): string | undefined {
  const raw = env[key]?.trim();
  return raw !== undefined && raw.length > 0 ? raw : undefined;
}

export type ManagedCallerEnvInfo = {
  readonly isManaged: boolean;
  readonly stateDir?: string;
  readonly workerId?: string;
  readonly workerToken?: string;
  readonly sessionId?: string;
  readonly callerToken?: string;
  readonly nativeSessionId?: string;
  readonly nestedDispatchHint: boolean;
  readonly hasDaemonCredentials: boolean;
};

/**
 * Inspects managed caller markers, injected session/worker tokens, and native
 * harness session identifiers without touching the filesystem or network.
 */
export function inspectManagedCallerEnv(
  env: Readonly<Record<string, string | undefined>>,
): ManagedCallerEnvInfo {
  const stateDir = readNonEmptyEnv(env, "STAR_MANAGED_STATE_DIR");
  const workerId = readNonEmptyEnv(env, "STAR_MANAGED_WORKER_ID");
  const workerToken = readNonEmptyEnv(env, "STAR_MANAGED_WORKER_TOKEN");
  const sessionId = readNonEmptyEnv(env, "STAR_MANAGED_SESSION_ID");
  const callerToken = readNonEmptyEnv(env, "STAR_MANAGED_CALLER_TOKEN");
  let nativeSessionId: string | undefined;
  for (const key of nativeSessionEnvKeys) {
    const val = readNonEmptyEnv(env, key);
    if (val !== undefined) {
      nativeSessionId = val;
      break;
    }
  }
  const rawNestedHint = env.STAR_MANAGED_NESTED_DISPATCH?.trim().toLowerCase();
  const nestedDispatchHint = rawNestedHint === "1" || rawNestedHint === "true";
  const isManaged =
    isManagedSubagentEnv(env) ||
    callerToken !== undefined ||
    workerToken !== undefined;
  const hasDaemonCredentials =
    callerToken !== undefined ||
    (workerToken !== undefined && nativeSessionId !== undefined);

  return {
    isManaged,
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(workerId !== undefined ? { workerId } : {}),
    ...(workerToken !== undefined ? { workerToken } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(callerToken !== undefined ? { callerToken } : {}),
    ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
    nestedDispatchHint,
    hasDaemonCredentials,
  };
}

/** Builds IPC headers forwarded to the running daemon for managed authorization checks. */
export function buildManagedCallerHeaders(
  info: ManagedCallerEnvInfo,
): Record<string, string> {
  if (!info.isManaged) {
    return {};
  }
  const headers: Record<string, string> = {
    [MANAGED_CALLER_HEADER]: "1",
  };
  if (info.callerToken !== undefined) {
    headers[MANAGED_TOKEN_HEADER] = info.callerToken;
  }
  if (info.workerToken !== undefined) {
    headers[MANAGED_WORKER_TOKEN_HEADER] = info.workerToken;
  }
  if (info.nativeSessionId !== undefined) {
    headers[MANAGED_NATIVE_SESSION_ID_HEADER] = info.nativeSessionId;
  }
  return headers;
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
        | "NODE_CONFIG_CORRUPT";
      readonly message: string;
    };

function formatInvalidEnvHubUrlMessage(normalizedMessage: string): string {
  return normalizedMessage.replace(
    /^Invalid Hub URL/u,
    "Invalid STAR_HUB_INGEST_URL",
  );
}

function formatInvalidEnvIngestTokenMessage(validationMessage: string): string {
  return `Invalid STAR_HUB_INGEST_TOKEN: ${validationMessage} Provide a single-line printable ASCII token, unset STAR_HUB_INGEST_TOKEN, or run \`star setup --hub-url <url> --token-stdin\`.`;
}

/**
 * Resolves and validates node archive destination from `STAR_HUB_INGEST_URL` and
 * `STAR_HUB_INGEST_TOKEN`. Unset archival env vars select `local_only`; setting URL or ingest
 * token requires its pair in the same environment. Hub query variables are ignored.
 */
export function resolveArchiveConfig(
  env: Readonly<Record<string, string | undefined>>,
): ResolvedArchiveConfig {
  const raw = env.STAR_HUB_INGEST_URL;
  const hubUrlPresent = raw !== undefined && raw !== "";
  const rawIngestToken = env.STAR_HUB_INGEST_TOKEN;
  const ingestTokenPresent =
    rawIngestToken !== undefined && rawIngestToken !== "";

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
          "Incomplete Hub environment configuration: STAR_HUB_INGEST_TOKEN is set without STAR_HUB_INGEST_URL. Provide both STAR_HUB_INGEST_URL and STAR_HUB_INGEST_TOKEN, unset STAR_HUB_INGEST_TOKEN, or run `star setup --hub-url <url> --token-stdin`.",
      };
    }
    return { ok: true, archiveMode: "local_only" };
  }

  if (!ingestTokenPresent) {
    return {
      ok: false,
      code: "INCOMPLETE_HUB_ENV_PAIR",
      message: `Incomplete Hub environment configuration: STAR_HUB_INGEST_URL (${normalizedHubUrl}) is set without STAR_HUB_INGEST_TOKEN. Provide both STAR_HUB_INGEST_URL and STAR_HUB_INGEST_TOKEN (never mix env URL with saved disk tokens), unset STAR_HUB_INGEST_URL, or run \`star setup --hub-url ${normalizedHubUrl} --token-stdin\`.`,
    };
  }
  return {
    ok: true,
    archiveMode: "hub",
    archiveHubUrl: normalizedHubUrl,
  };
}

/**
 * Summarizes caller Hub ingest environment variables without ever leaking plaintext tokens or URL secrets.
 */
export function buildCallerArchiveIntent(
  env: Readonly<Record<string, string | undefined>>,
): CallerArchiveIntent {
  const rawUrl = env.STAR_HUB_INGEST_URL;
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

  return {
    hubUrlPresent,
    ...(hubUrl !== undefined ? { hubUrl } : {}),
    ...(hubUrlError !== undefined ? { hubUrlError } : {}),
    ingestTokenPresent,
    ...(ingestTokenFingerprint !== undefined ? { ingestTokenFingerprint } : {}),
    ...(ingestTokenError !== undefined ? { ingestTokenError } : {}),
  };
}
