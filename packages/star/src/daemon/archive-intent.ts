import type {
  ArchiveMode,
  ArchiveNotice,
  CallerArchiveIntent,
} from "@star/protocol";

import { normalizeHubUrl } from "../shared/env.ts";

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
    | "NODE_CONFIG_CORRUPT";
}

export type ArchiveIntentConflictCode =
  | "INVALID_HUB_URL"
  | "INVALID_HUB_INGEST_TOKEN"
  | "NODE_CONFIG_CORRUPT"
  | "UNAPPLIED_NODE_CONFIG"
  | "INCOMPLETE_HUB_ENV_PAIR";

export type SessionArchiveIntentResolution =
  | {
      readonly ok: true;
      readonly archiveMode: ArchiveMode;
      readonly archiveHubUrl?: string;
      readonly archiveNotice?: ArchiveNotice;
    }
  | {
      readonly ok: false;
      readonly code: ArchiveIntentConflictCode;
      readonly message: string;
    };

/**
 * Resolves a new session's immutable archival destination under the node's
 * single-hub reporting configuration.
 *
 * Invalid, incomplete, corrupt, or unapplied archival configurations are still
 * rejected before creating any session or worktree. When the caller declares a
 * valid ingest destination that conflicts with the node's active reporting
 * setting (or omits ingest variables against an ephemeral-env daemon), session
 * creation proceeds strictly as `local_only` with an explicit `archiveNotice`
 * (`queued: false`) so neither Hub receives the new session and later config
 * alignment never backfills it.
 */
export function resolveSessionArchiveIntent(options: {
  readonly callerArchiveIntent?: CallerArchiveIntent;
  readonly daemon: ArchiveIntentDaemonState;
  readonly allowUnsetCallerForEphemeralEnv?: boolean;
}): SessionArchiveIntentResolution {
  const {
    daemon,
    callerArchiveIntent: caller,
    allowUnsetCallerForEphemeralEnv = false,
  } = options;

  if (daemon.configState === "corrupt") {
    const detail =
      daemon.configError ??
      "Node config.json is corrupt or unreadable and cannot be used for archiving.";
    return {
      ok: false,
      code: "NODE_CONFIG_CORRUPT",
      message: `${detail} Run \`star setup\` to repair config.json.`,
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
            "Invalid STAR_HUB_INGEST_URL in caller environment. Provide a valid http:// or https:// URL without credentials, queries, or fragments.",
        };
      }
      const normalized = normalizeHubUrl(caller.hubUrl);
      if (!normalized.ok) {
        return {
          ok: false,
          code: "INVALID_HUB_URL",
          message: normalized.message.replace(
            /^Invalid Hub URL/u,
            "Invalid STAR_HUB_INGEST_URL",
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
            "Invalid STAR_HUB_INGEST_TOKEN in caller environment: missing token fingerprint. Provide a single-line printable ASCII token, unset STAR_HUB_INGEST_TOKEN, or run `star setup --hub-url <url> --token-stdin`.",
        };
      }
    }

    if (normalizedCallerHubUrl !== undefined) {
      if (!caller.ingestTokenPresent) {
        return {
          ok: false,
          code: "INCOMPLETE_HUB_ENV_PAIR",
          message: `Incomplete Hub environment configuration in caller environment: STAR_HUB_INGEST_URL (${normalizedCallerHubUrl}) requires STAR_HUB_INGEST_TOKEN in the same environment (never combine env STAR_HUB_INGEST_URL with saved config.json tokens). Set STAR_HUB_INGEST_TOKEN, unset STAR_HUB_INGEST_URL, or run \`star setup --hub-url ${normalizedCallerHubUrl} --token-stdin\`.`,
        };
      }
    } else if (caller.ingestTokenPresent) {
      return {
        ok: false,
        code: "INCOMPLETE_HUB_ENV_PAIR",
        message:
          "Incomplete Hub environment configuration in caller environment: STAR_HUB_INGEST_TOKEN is set without STAR_HUB_INGEST_URL. Set STAR_HUB_INGEST_URL in the same environment, unset STAR_HUB_INGEST_TOKEN, or run `star setup --hub-url <url> --token-stdin`.",
      };
    }
  }

  if (daemon.hasPendingConfigChanges) {
    return {
      ok: false,
      code: "UNAPPLIED_NODE_CONFIG",
      message:
        "Node config.json has unapplied changes on disk that differ from the running daemon's active archive configuration. Run `star setup --apply` or restart the daemon (`star daemon restart`).",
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
        ok: true,
        archiveMode: "local_only",
        archiveNotice: {
          code: "ARCHIVE_DESTINATION_CONFLICT",
          queued: false,
          callerHubUrl: normalizedCallerHubUrl,
          message: `Archive destination conflict: caller environment targets Hub ${normalizedCallerHubUrl}, while the node is configured for local-only retention. Continuing in local-only mode; this session was not queued and will not be backfilled when configuration later matches.`,
        },
      };
    }
    if (normalizedCallerHubUrl !== daemon.effectiveHubUrl) {
      return {
        ok: true,
        archiveMode: "local_only",
        archiveNotice: {
          code: "ARCHIVE_DESTINATION_CONFLICT",
          queued: false,
          callerHubUrl: normalizedCallerHubUrl,
          nodeHubUrl: daemon.effectiveHubUrl,
          message: `Archive destination conflict: caller environment targets Hub ${normalizedCallerHubUrl}, while the node targets ${daemon.effectiveHubUrl}. Continuing in local-only mode; this session was not queued and will not be backfilled when configuration later matches.`,
        },
      };
    }
    if (daemon.effectiveTokenFingerprint === undefined) {
      return {
        ok: true,
        archiveMode: "local_only",
        archiveNotice: {
          code: "ARCHIVE_DESTINATION_CONFLICT",
          queued: false,
          callerHubUrl: normalizedCallerHubUrl,
          nodeHubUrl: daemon.effectiveHubUrl,
          message: `Archive destination conflict: caller provides STAR_HUB_INGEST_TOKEN for ${normalizedCallerHubUrl}, while the running daemon (${daemon.effectiveSource}) has no active ingest token loaded for ${daemon.effectiveHubUrl}. Continuing in local-only mode; this session was not queued and will not be backfilled when configuration later matches.`,
        },
      };
    }
    if (caller.ingestTokenFingerprint !== daemon.effectiveTokenFingerprint) {
      return {
        ok: true,
        archiveMode: "local_only",
        archiveNotice: {
          code: "ARCHIVE_DESTINATION_CONFLICT",
          queued: false,
          callerHubUrl: normalizedCallerHubUrl,
          nodeHubUrl: daemon.effectiveHubUrl,
          message: `Archive destination conflict: caller STAR_HUB_INGEST_TOKEN for ${normalizedCallerHubUrl} does not match the ingest token active in the running daemon (${daemon.effectiveSource}). Continuing in local-only mode; this session was not queued and will not be backfilled when configuration later matches.`,
        },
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
    if (
      allowUnsetCallerForEphemeralEnv &&
      daemon.effectiveHubUrl !== undefined
    ) {
      return {
        ok: true,
        archiveMode: "hub",
        archiveHubUrl: daemon.effectiveHubUrl,
      };
    }
    return {
      ok: true,
      archiveMode: "local_only",
      archiveNotice: {
        code: "ARCHIVE_DESTINATION_CONFLICT",
        queued: false,
        ...(daemon.effectiveHubUrl !== undefined
          ? { nodeHubUrl: daemon.effectiveHubUrl }
          : {}),
        message: `Archive destination conflict: caller environment sets no Hub archival variables, while the running daemon uses ephemeral environment archiving targeting ${daemon.effectiveHubUrl ?? "an active Hub"} without a persisted node default. Continuing in local-only mode; this session was not queued and will not be backfilled when configuration later matches.`,
      },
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
