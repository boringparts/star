/**
 * Structured error categories exposed by `@boringparts/star/tickets` so callers
 * can distinguish usage errors, missing graphs/tickets, conflicts, legacy
 * formats, storage failures, and managed-caller restrictions.
 */
export type StarTicketsErrorCategory =
  | "invalid_argument"
  | "not_found"
  | "state_conflict"
  | "unsupported_format"
  | "storage_error"
  | "managed_forbidden";

export type StarTicketsErrorInit = {
  readonly category: StarTicketsErrorCategory;
  readonly code: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
};

/**
 * Typed error thrown by all `@boringparts/star/tickets` operations.
 */
export class StarTicketsError extends Error {
  override readonly name = "StarTicketsError";
  readonly category: StarTicketsErrorCategory;
  readonly code: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(init: StarTicketsErrorInit) {
    super(
      init.message,
      init.cause !== undefined ? { cause: init.cause } : undefined,
    );
    this.category = init.category;
    this.code = init.code;
    if (init.details !== undefined) {
      this.details = init.details;
    }
  }
}

/**
 * Type guard checking whether an unknown thrown value is a `StarTicketsError`.
 */
export function isStarTicketsError(value: unknown): value is StarTicketsError {
  return (
    value instanceof StarTicketsError ||
    (typeof value === "object" &&
      value !== null &&
      (value as { readonly name?: unknown }).name === "StarTicketsError" &&
      typeof (value as { readonly category?: unknown }).category === "string" &&
      typeof (value as { readonly code?: unknown }).code === "string")
  );
}
