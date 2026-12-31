import { isTerminalTurnStatus, type Turn } from "@star/protocol";
import {
  parseHarnessSelection,
  type VerificationHarnessName,
} from "@star/tooling-config/verification-env";

import type { StarModelsData } from "../support/cli-runner.ts";

export type LiveSelection = {
  readonly harnesses: readonly VerificationHarnessName[];
  readonly version: string;
  readonly model?: string;
};

export function parseLiveSelection(args: readonly string[]): LiveSelection {
  const { selected, selection, model } = parseHarnessSelection("live", args);
  return {
    harnesses: selected,
    version: selection,
    ...(model !== undefined ? { model } : {}),
  };
}

export type LiveTarget = {
  readonly harness: VerificationHarnessName;
  readonly model: string;
  readonly provider?: string;
  readonly effort?: string;
};

export type LiveCheck =
  | { readonly status: "PASS" }
  | { readonly status: "UNVERIFIED" | "FAIL"; readonly error: string };

export function selectLiveTarget(options: {
  readonly harness: VerificationHarnessName;
  readonly version: string;
  readonly catalog: Pick<StarModelsData, "harnesses" | "models">;
  readonly model?: string | undefined;
}):
  | { readonly status: "PASS"; readonly target: LiveTarget }
  | Exclude<LiveCheck, { status: "PASS" }> {
  const { harness, version, catalog, model } = options;
  const health = catalog.harnesses.find((item) => item.harness === harness);
  if (health?.status !== "ready") {
    return {
      status: health?.status === "protocol_error" ? "FAIL" : "UNVERIFIED",
      error:
        `${harness} reported ${health?.status ?? "no health information"}. ${health?.message ?? ""}`.trim(),
    };
  }
  if (health.version !== version) {
    return {
      status: "UNVERIFIED",
      error: `Expected ${harness} ${version}, observed ${health.version ?? "unknown version"}`,
    };
  }
  const candidates = catalog.models.filter(
    (item) =>
      item.harness === harness &&
      item.enabled &&
      (model === undefined || item.model === model),
  );
  const selected =
    candidates.find((item) => item.defaultEffort !== undefined) ??
    candidates[0];
  if (selected === undefined) {
    return {
      status: "UNVERIFIED",
      error:
        model === undefined
          ? `No enabled ${harness} model found`
          : `Model '${model}' is unavailable on ${harness}`,
    };
  }
  const effort =
    selected.defaultEffort ??
    (selected.supportedEfforts.includes("medium")
      ? "medium"
      : selected.supportedEfforts[0]);
  return {
    status: "PASS",
    target: {
      harness,
      model: selected.model,
      ...(selected.provider !== undefined
        ? { provider: selected.provider }
        : {}),
      ...(effort !== undefined ? { effort } : {}),
    },
  };
}

export type LiveSharedChecks = Record<
  | "environment"
  | "archiveConfirmation"
  | "hubArchive"
  | "offlineExport"
  | "cleanup",
  LiveCheck
>;

export function liveStatus(
  harnesses: readonly { readonly status: LiveCheck["status"] }[],
  shared: LiveSharedChecks,
): LiveCheck["status"] {
  const checks = [...harnesses, ...Object.values(shared)];
  if (checks.some(({ status }) => status === "FAIL")) {
    return "FAIL";
  }
  return harnesses.length > 0 && checks.every(({ status }) => status === "PASS")
    ? "PASS"
    : "UNVERIFIED";
}

export function isStoppedLiveTurn(
  expectedTurnId: string,
  turn: Pick<Turn, "turnId" | "status"> | undefined,
): boolean {
  return turn?.turnId === expectedTurnId && isTerminalTurnStatus(turn.status);
}

export function checkLiveTurn(
  turn: Pick<Turn, "status" | "error" | "observedTarget">,
  expectedVersion: string,
): LiveCheck {
  const version = turn.observedTarget?.harnessVersion;
  if (version !== undefined && version !== expectedVersion) {
    return {
      status: "UNVERIFIED",
      error: `Expected version ${expectedVersion}, turn reported ${version}`,
    };
  }
  if (turn.status === "completed") {
    return { status: "PASS" };
  }
  const { code, message } = turn.error ?? {
    code: "unknown",
    message: "No detail",
  };
  const unavailable =
    [
      "auth_failed",
      "rate_limited",
      "target_unavailable",
      "spawn_failed",
      "unknown",
    ].includes(code) ||
    (code === "not_found" &&
      turn.observedTarget?.nativeSessionId === undefined) ||
    (code === "harness_error" &&
      /(?:unauthori[sz]ed|authenticat|quota|credits?|rate.limit|unavailable|model .+ is not available|timed? ?out|network|connection|\b(?:401|403|429|50[0234])\b)/iu.test(
        message,
      ));
  return {
    status: unavailable ? "UNVERIFIED" : "FAIL",
    error: `Turn ${turn.status} (${code}). ${message}`,
  };
}
