/**
 * Structured error categories exposed by `@boringparts/star/client` so callers can
 * distinguish missing resources, usage errors, state/node/config conflicts,
 * managed-caller blocks, malformed responses, cancellations, and transport faults.
 */
export type StarClientErrorCategory =
  | "managed_forbidden"
  | "invalid_argument"
  | "config_conflict"
  | "node_conflict"
  | "transport_failed"
  | "not_found"
  | "state_conflict"
  | "invalid_response"
  | "aborted";

export type StarClientErrorInit = {
  readonly category: StarClientErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable?: boolean;
  readonly cause?: unknown;
};

/**
 * Typed client error thrown by all `@boringparts/star/client` operations.
 */
export class StarClientError extends Error {
  override readonly name = "StarClientError";
  readonly category: StarClientErrorCategory;
  readonly code: string;
  readonly status?: number;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly retryable: boolean;

  constructor(init: StarClientErrorInit) {
    super(
      init.message,
      init.cause !== undefined ? { cause: init.cause } : undefined,
    );
    this.category = init.category;
    this.code = init.code;
    if (init.status !== undefined) {
      this.status = init.status;
    }
    if (init.details !== undefined) {
      this.details = init.details;
    }
    this.retryable = init.retryable ?? init.category === "transport_failed";
  }
}

/**
 * Type guard checking whether an unknown thrown value is a `StarClientError`.
 */
export function isStarClientError(value: unknown): value is StarClientError {
  return (
    value instanceof StarClientError ||
    (typeof value === "object" &&
      value !== null &&
      (value as { readonly name?: unknown }).name === "StarClientError" &&
      typeof (value as { readonly category?: unknown }).category === "string" &&
      typeof (value as { readonly code?: unknown }).code === "string")
  );
}
