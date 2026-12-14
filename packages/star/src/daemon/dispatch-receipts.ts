import { createHash } from "node:crypto";
import path from "node:path";

import type { WorkspaceMode } from "@star/protocol";

function sha256Json(value: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(value), "utf8")
    .digest("hex");
}

/**
 * Normalizes a requested working directory syntactically without touching disk
 * so idempotent retries succeed even if the original directory was moved or deleted.
 */
export function normalizeDispatchCwd(rawCwd: string): string {
  return path.resolve(rawCwd);
}

/**
 * Computes the canonical deduplication fingerprint for a `create` request.
 * Includes `localOnly` as a normalized boolean so archive-intent overrides
 * share the same single-source fingerprint contract.
 */
export function computeCreateRequestFingerprint(input: {
  readonly harness: string;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly workspace: WorkspaceMode;
  readonly cwd: string;
  readonly localOnly?: boolean | undefined;
}): string {
  return sha256Json({
    operation: "create",
    harness: input.harness,
    model: input.model,
    effort: input.effort ?? null,
    workspace: input.workspace,
    cwd: normalizeDispatchCwd(input.cwd),
    localOnly: Boolean(input.localOnly),
  });
}

/** Computes the canonical deduplication fingerprint for a `send` turn request. */
export function computeSendRequestFingerprint(
  sessionId: string,
  input: {
    readonly prompt: string;
  },
): string {
  return sha256Json({
    operation: "send",
    sessionId,
    prompt: input.prompt,
  });
}

/**
 * Computes the canonical deduplication fingerprint for an atomic `invoke` request.
 * Includes `localOnly` as a normalized boolean so archive-intent overrides
 * share the same single-source fingerprint contract.
 */
export function computeInvokeRequestFingerprint(input: {
  readonly harness: string;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly workspace: WorkspaceMode;
  readonly cwd: string;
  readonly prompt: string;
  readonly localOnly?: boolean | undefined;
}): string {
  return sha256Json({
    operation: "invoke",
    harness: input.harness,
    model: input.model,
    effort: input.effort ?? null,
    workspace: input.workspace,
    cwd: normalizeDispatchCwd(input.cwd),
    prompt: input.prompt,
    localOnly: Boolean(input.localOnly),
  });
}

/** Builds a structured HTTP 409 conflict payload for mismatched `requestId` reuse. */
export function buildIdempotencyConflictError(options: {
  readonly existingSessionId: string;
  readonly existingTurnId?: string | undefined;
  readonly retentionNote?: string | undefined;
}): {
  readonly status: 409;
  readonly body: {
    readonly code: string;
    readonly message: string;
    readonly existingSessionId: string;
    readonly existingTurnId?: string;
  };
} {
  return {
    status: 409,
    body: {
      code: "IDEMPOTENCY_CONFLICT",
      message: `A different request was already accepted with the same requestId.${options.retentionNote ?? ""}`,
      existingSessionId: options.existingSessionId,
      ...(options.existingTurnId !== undefined
        ? { existingTurnId: options.existingTurnId }
        : {}),
    },
  };
}
