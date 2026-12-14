import type { ArchiveMode, CallerArchiveIntent } from "@star/protocol";

import {
  formatReadTokenCannotArchiveMessage,
  normalizeHubUrl,
} from "../shared/env.ts";

export interface ArchiveIntentDaemonState {
  readonly configState: "ok" | "missing" | "corrupt";
  readonly configError?: string;
  readonly hasPendingConfigChanges: boolean;
  readonly effectiveSource: "none" | "persisted" | "ephemeral_env";
  readonly effectiveHubUrl?: string;
  readonly effectiveTokenFingerprint?: string;
  readonly daemonArchiveError?: string;
  readonly daemonArchiveErrorCode?:
    | "INVALID_HUB_URL"
    | "INVALID_HUB_INGEST_TOKEN"
    | "INCOMPLETE_HUB_ENV_PAIR"
    | "HUB_READ_TOKEN_CANNOT_ARCHIVE"
    | "NODE_CONFIG_CORRUPT";
}

export type ArchiveIntentConflictCode =
  | "INVALID_HUB_URL"
  | "INVALID_HUB_INGEST_TOKEN"
  | "NODE_CONFIG_CORRUPT"
  | "UNAPPLIED_NODE_CONFIG"
  | "INCOMPLETE_HUB_ENV_PAIR"
  | "HUB_READ_TOKEN_CANNOT_ARCHIVE"
  | "ARCHIVE_DESTINATION_CONFLICT";

export type SessionArchiveIntentResolution =
  | {
      readonly ok: true;
      readonly archiveMode: ArchiveMode;
      readonly archiveHubUrl?: string;
    }
  | {
      readonly ok: false;
      readonly code: ArchiveIntentConflictCode;
      readonly message: string;
    };

/**
 * Resolves a new session's immutable archival destination and rejects conflicting,
 * incomplete, unapplied, or corrupt archival configuration before any session,
 * worktree, or harness worker is created.
 *
 * Explicit `localOnly: true` overrides archival conflicts while preserving all
 * non-archival safety checks (`cwd`, worktree locks, target validation, capacity).
 */
export function resolveSessionArchiveIntent(options: {
  readonly localOnly?: boolean;
  readonly callerArchiveIntent?: CallerArchiveIntent;
  readonly daemon: ArchiveIntentDaemonState;
}): SessionArchiveIntentResolution {
  if (options.localOnly === true) {
    return { ok: true, archiveMode: "local_only" };
  }

  const { daemon, callerArchiveIntent: caller } = options;

  if (daemon.configState === "corrupt") {
    const detail =
      daemon.configError ??
      "Node config.json is corrupt or unreadable and cannot be used for archiving.";
    return {
      ok: false,
      code: "NODE_CONFIG_CORRUPT",
      message: `${detail} Run \`star setup\` to repair config.json, or pass \`--local-only\` to keep this session local.`,
    };
  }

  let normalizedCallerHubUrl: string | undefined;
  if (caller !== undefined) {
    if (caller.hubUrlPresent) {
      if (caller.hubUrlError !== undefined) {
        return {
          ok: false,
          code: "INVALID_HUB_URL",
          message: caller.hubUrlError,
        };
      }
      if (caller.hubUrl === undefined || caller.hubUrl === "<invalid>") {
        return {
          ok: false,
          code: "INVALID_HUB_URL",
          message:
            "Invalid STAR_HUB_URL in caller environment. Provide a valid http:// or https:// URL without credentials, queries, or fragments, or pass `--local-only`.",
        };
      }
      const normalized = normalizeHubUrl(caller.hubUrl);
      if (!normalized.ok) {
        return {
          ok: false,
          code: "INVALID_HUB_URL",
          message: normalized.message.replace(
            /^Invalid Hub URL/u,
            "Invalid STAR_HUB_URL",
          ),
        };
      }
      normalizedCallerHubUrl = normalized.hubUrl;
    }

    if (caller.ingestTokenPresent) {
      if (caller.ingestTokenError !== undefined) {
        return {
          ok: false,
          code: "INVALID_HUB_INGEST_TOKEN",
          message: caller.ingestTokenError,
        };
      }
      if (caller.ingestTokenFingerprint === undefined) {
        return {
          ok: false,
          code: "INVALID_HUB_INGEST_TOKEN",
          message:
            "Invalid STAR_HUB_INGEST_TOKEN in caller environment: missing token fingerprint. Provide a single-line printable ASCII token, unset STAR_HUB_INGEST_TOKEN, or pass `--local-only`.",
        };
      }
    }

    if (normalizedCallerHubUrl !== undefined) {
      if (!caller.ingestTokenPresent) {
        if (caller.readTokenPresent) {
          return {
            ok: false,
            code: "HUB_READ_TOKEN_CANNOT_ARCHIVE",
            message: formatReadTokenCannotArchiveMessage(
              normalizedCallerHubUrl,
            ),
          };
        }
        return {
          ok: false,
          code: "INCOMPLETE_HUB_ENV_PAIR",
          message: `Incomplete Hub environment configuration in caller environment: STAR_HUB_URL (${normalizedCallerHubUrl}) requires STAR_HUB_INGEST_TOKEN in the same environment (never combine env STAR_HUB_URL with saved config.json tokens). Set STAR_HUB_INGEST_TOKEN, unset STAR_HUB_URL, run \`star setup\`, or pass \`--local-only\`.`,
        };
      }
    } else {
      if (caller.ingestTokenPresent) {
        return {
          ok: false,
          code: "INCOMPLETE_HUB_ENV_PAIR",
          message:
            "Incomplete Hub environment configuration in caller environment: STAR_HUB_INGEST_TOKEN is set without STAR_HUB_URL. Set STAR_HUB_URL in the same environment, unset STAR_HUB_INGEST_TOKEN (or run `star setup`), or pass `--local-only`.",
        };
      }
      if (caller.readTokenPresent && daemon.effectiveSource !== "persisted") {
        return {
          ok: false,
          code: "HUB_READ_TOKEN_CANNOT_ARCHIVE",
          message: formatReadTokenCannotArchiveMessage(),
        };
      }
    }
  }

  if (daemon.hasPendingConfigChanges) {
    return {
      ok: false,
      code: "UNAPPLIED_NODE_CONFIG",
      message:
        "Node config.json has unapplied changes on disk that differ from the running daemon's active archive configuration. Run `star setup --apply` or restart the daemon (`star daemon restart`), or pass `--local-only`.",
    };
  }

  if (
    daemon.effectiveSource === "none" &&
    daemon.daemonArchiveError !== undefined
  ) {
    return {
      ok: false,
      code: daemon.daemonArchiveErrorCode ?? "INVALID_HUB_URL",
      message: daemon.daemonArchiveError,
    };
  }

  if (
    caller !== undefined &&
    normalizedCallerHubUrl !== undefined &&
    caller.ingestTokenPresent
  ) {
    if (
      daemon.effectiveSource === "none" ||
      daemon.effectiveHubUrl === undefined
    ) {
      return {
        ok: false,
        code: "ARCHIVE_DESTINATION_CONFLICT",
        message: `Archive destination conflict: caller environment targets Hub ${normalizedCallerHubUrl}, whereas the running daemon is configured for local-only retention (effectiveSource=none). Run \`star setup --hub-url ${normalizedCallerHubUrl} --token-stdin\`, restart the daemon with matching STAR_HUB_URL and STAR_HUB_INGEST_TOKEN, unset those variables to stay local-only, or pass \`--local-only\`.`,
      };
    }
    if (normalizedCallerHubUrl !== daemon.effectiveHubUrl) {
      return {
        ok: false,
        code: "ARCHIVE_DESTINATION_CONFLICT",
        message: `Archive destination conflict: caller environment targets Hub ${normalizedCallerHubUrl}, whereas the running daemon (${daemon.effectiveSource}) targets ${daemon.effectiveHubUrl}. Align STAR_HUB_URL and STAR_HUB_INGEST_TOKEN with ${daemon.effectiveHubUrl}, run \`star setup --hub-url ${normalizedCallerHubUrl} --token-stdin\`, unset caller Hub env vars, or pass \`--local-only\`.`,
      };
    }
    if (daemon.effectiveTokenFingerprint === undefined) {
      return {
        ok: false,
        code: "ARCHIVE_DESTINATION_CONFLICT",
        message: `Archive destination conflict: caller provides STAR_HUB_INGEST_TOKEN for ${normalizedCallerHubUrl}, but the running daemon (${daemon.effectiveSource}) has no active ingest token loaded for ${daemon.effectiveHubUrl}. Run \`star setup --hub-url ${normalizedCallerHubUrl} --token-stdin\`, unset caller Hub env vars, or pass \`--local-only\`.`,
      };
    }
    if (caller.ingestTokenFingerprint !== daemon.effectiveTokenFingerprint) {
      return {
        ok: false,
        code: "ARCHIVE_DESTINATION_CONFLICT",
        message: `Archive destination conflict: caller STAR_HUB_INGEST_TOKEN for ${normalizedCallerHubUrl} does not match the ingest token active in the running daemon (${daemon.effectiveSource}). Align STAR_HUB_INGEST_TOKEN with the daemon or run \`star setup --hub-url ${normalizedCallerHubUrl} --token-stdin\`, or pass \`--local-only\`.`,
      };
    }
    return {
      ok: true,
      archiveMode: "hub",
      archiveHubUrl: daemon.effectiveHubUrl,
    };
  }

  // Caller provided no Hub archival environment variables.
  if (daemon.effectiveSource === "ephemeral_env") {
    return {
      ok: false,
      code: "ARCHIVE_DESTINATION_CONFLICT",
      message: `Archive destination conflict: caller environment has no Hub archival variables set, while the running daemon was started with ephemeral environment archival targeting ${daemon.effectiveHubUrl ?? "an active Hub"} without a persisted node default. Export matching STAR_HUB_URL and STAR_HUB_INGEST_TOKEN, run \`star setup --hub-url ${daemon.effectiveHubUrl ?? "<hub-url>"} --token-stdin\` to persist the node default, restart the daemon cleanly for local-only mode, or pass \`--local-only\`.`,
    };
  }
  if (
    daemon.effectiveSource === "persisted" &&
    daemon.effectiveHubUrl !== undefined
  ) {
    return {
      ok: true,
      archiveMode: "hub",
      archiveHubUrl: daemon.effectiveHubUrl,
    };
  }
  return { ok: true, archiveMode: "local_only" };
}
