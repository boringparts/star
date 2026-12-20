import type { HubApi } from "@star/api/rpc";
import {
  hubErrorBodySchema,
  validationErrorBodySchema,
  verifyHubArchiveProtocolHeader,
} from "@star/protocol";
import { hc } from "hono/client";

export type HubClient = ReturnType<typeof hc<HubApi>>;

export type HubCliDependencies = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly signal?: AbortSignal;
};

export type HubConnectionFailure = {
  readonly kind: "failure";
  readonly code:
    | "MISSING_HUB_URL"
    | "INVALID_HUB_URL"
    | "HUB_UNREACHABLE"
    | "UNAUTHORIZED"
    | "FORBIDDEN"
    | "NOT_FOUND"
    | "CONFLICT"
    | "TOOL_CALL_TURN_MISMATCH"
    | "BAD_REQUEST"
    | "UNPROCESSABLE_ENTITY"
    | "HTTP_ERROR"
    | "PROTOCOL_INCOMPATIBLE"
    | "ABORTED"
    | "INVALID_RESPONSE"
    | "WRITE_FAILED"
    | "EXPORT_FAILED"
    | "EXPORT_INCOMPLETE"
    | "EXPORT_DESTINATION_EXISTS";
  readonly message: string;
  readonly statusCode?: number;
  readonly serverCode?: string;
};

export type ResolvedHubConnection =
  | {
      readonly ok: true;
      readonly baseUrl: string;
      readonly headers: Readonly<Record<string, string>>;
      readonly client: HubClient;
    }
  | {
      readonly ok: false;
      readonly failure: HubConnectionFailure;
    };

/**
 * Resolves the Hub base URL (`--hub-url` first, then `STAR_HUB_READ_URL`) and
 * read-only bearer token (`--token` first, then `STAR_HUB_READ_TOKEN`).
 * Never falls back when an explicit override is invalid or unreachable.
 */
export function resolveHubConnection(options: {
  readonly hubUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): ResolvedHubConnection {
  const rawUrl =
    options.hubUrl !== undefined
      ? options.hubUrl.trim()
      : options.env.STAR_HUB_READ_URL?.trim();

  if (rawUrl === undefined || rawUrl.length === 0) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "MISSING_HUB_URL",
        message:
          "Hub URL is required. Pass --hub-url <url> or set the STAR_HUB_READ_URL environment variable.",
      },
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "INVALID_HUB_URL",
        message:
          "Invalid Hub URL. Provide a valid http:// or https:// URL via --hub-url or STAR_HUB_READ_URL.",
      },
    };
  }

  if (
    (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
    parsedUrl.hostname.length === 0
  ) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "INVALID_HUB_URL",
        message:
          "Invalid Hub URL. Only http:// and https:// URLs with a host are supported.",
      },
    };
  }

  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "INVALID_HUB_URL",
        message:
          "Invalid Hub URL. Hub URL must not include embedded credentials.",
      },
    };
  }

  if (
    parsedUrl.search.length > 0 ||
    parsedUrl.hash.length > 0 ||
    rawUrl.includes("?") ||
    rawUrl.includes("#")
  ) {
    return {
      ok: false,
      failure: {
        kind: "failure",
        code: "INVALID_HUB_URL",
        message:
          "Invalid Hub URL. Hub base URL must not include a query string (?...) or fragment (#...).",
      },
    };
  }

  const normalizedUrl = parsedUrl.toString().replace(/\/+$/u, "");
  const resolvedToken =
    options.token !== undefined
      ? options.token.trim()
      : options.env.STAR_HUB_READ_TOKEN?.trim();

  const headers: Record<string, string> = {};
  if (resolvedToken !== undefined && resolvedToken.length > 0) {
    headers.authorization = `Bearer ${resolvedToken}`;
  }

  return {
    ok: true,
    baseUrl: normalizedUrl,
    headers,
    client: hc<HubApi>(normalizedUrl),
  };
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Strips any active Hub read token (and its non-empty line substrings) from a
 * diagnostic message so low-level HTTP/header/server errors never echo credentials.
 */
export function redactHubToken(
  text: string,
  token: string | undefined,
): string {
  if (text.length === 0 || token === undefined || token.length === 0) {
    return text;
  }
  const candidates = new Set<string>();
  const addCandidate = (value: string): void => {
    if (value.length > 0) {
      candidates.add(value);
    }
  };
  addCandidate(token);
  addCandidate(token.trim());
  addCandidate(token.replace(/\r\n/gu, "\n"));
  for (const line of token.split(/\r\n|\r|\n/u)) {
    addCandidate(line);
    addCandidate(line.trim());
  }
  const ordered = [...candidates].toSorted((a, b) => b.length - a.length);
  if (ordered.length === 0) {
    return text;
  }
  const pattern = new RegExp(ordered.map(escapeRegExp).join("|"), "gu");
  return text.replace(pattern, "[REDACTED]");
}

/** Redacts the active bearer token from a structured `HubConnectionFailure`, if present. */
export function redactHubFailure(
  failure: HubConnectionFailure,
  headers: Readonly<Record<string, string>>,
): HubConnectionFailure {
  const auth = headers.authorization;
  if (auth === undefined || !auth.startsWith("Bearer ")) {
    return failure;
  }
  const token = auth.slice("Bearer ".length);
  const redactedMessage = redactHubToken(failure.message, token);
  if (redactedMessage === failure.message) {
    return failure;
  }
  return {
    ...failure,
    message: redactedMessage,
  };
}

/** Returns true when an error value represents an abort exception (e.g. DOMException AbortError). */
export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    (typeof error === "object" &&
      error !== null &&
      "name" in error &&
      error.name === "AbortError")
  );
}

/** Formats an unknown thrown value into a safe human-readable error detail string. */
export function formatHubErrorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.cause instanceof Error
      ? `${error.message} (${error.cause.message})`
      : error.message;
  }
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
}

/** Builds a structured `ABORTED` failure for cancelled Hub requests or response reads. */
export function createAbortedFailure(baseUrl: string): HubConnectionFailure {
  return {
    kind: "failure",
    code: "ABORTED",
    message: `Request to Hub '${baseUrl}' was aborted.`,
  };
}

/** Formats network / abort errors caught around `hc<HubApi>` calls into structured failures. */
export function mapHubRequestException(
  error: unknown,
  baseUrl: string,
  signal?: AbortSignal,
): HubConnectionFailure {
  if (signal?.aborted || isAbortError(error)) {
    return createAbortedFailure(baseUrl);
  }
  return {
    kind: "failure",
    code: "HUB_UNREACHABLE",
    message: `Unable to reach Hub at '${baseUrl}': ${formatHubErrorDetail(error)}`,
  };
}

/** Formats Zod/server field validation issues into a readable semicolon-separated summary. */
export function formatHubValidationIssues(
  issues: readonly {
    readonly path: readonly PropertyKey[];
    readonly message: string;
  }[],
  emptyPathLabel = "input",
): string {
  return issues
    .map(
      (issue) =>
        `${issue.path.map(String).join(".") || emptyPathLabel}: ${issue.message}`,
    )
    .join("; ");
}

/**
 * Checks a Hub HTTP response's `X-Star-Archive-Protocol` header before reading
 * the body. Cancels incompatible response streams and returns a structured
 * `PROTOCOL_INCOMPATIBLE` failure without guessing from HTTP status alone.
 */
export async function checkHubProtocolResponse(
  response: {
    readonly status: number;
    readonly headers: Headers | Readonly<Record<string, string | undefined>>;
    readonly body?: { cancel(): Promise<unknown> } | null;
  },
  baseUrl: string,
): Promise<HubConnectionFailure | undefined> {
  const protocolCheck = verifyHubArchiveProtocolHeader(response.headers);
  if (protocolCheck.ok) {
    return undefined;
  }
  await response.body?.cancel().catch(() => {});
  return {
    kind: "failure",
    code: "PROTOCOL_INCOMPATIBLE",
    serverCode: protocolCheck.code,
    statusCode: response.status,
    message: `Incompatible Hub archive protocol at '${baseUrl}' (HTTP ${String(response.status)}): ${protocolCheck.message}`,
  };
}

/** Parses non-200 HTTP responses from Hub read endpoints into consistent CLI failures. */
export async function readHubHttpFailure(
  response: {
    readonly status: number;
    readonly headers: Headers | Readonly<Record<string, string | undefined>>;
    readonly body?: { cancel(): Promise<unknown> } | null;
    json(): Promise<unknown>;
  },
  baseUrl: string,
  signal?: AbortSignal,
): Promise<HubConnectionFailure> {
  if (signal?.aborted) {
    await response.body?.cancel().catch(() => {});
    return createAbortedFailure(baseUrl);
  }

  const protocolFailure = await checkHubProtocolResponse(response, baseUrl);
  if (protocolFailure !== undefined) {
    return protocolFailure;
  }

  let serverMessage: string | undefined;
  let serverCode: string | undefined;

  try {
    const raw: unknown = await response.json();
    if (signal?.aborted) {
      return createAbortedFailure(baseUrl);
    }
    // Match validation errors before the broader Hub error shape so field-level `issues` are preserved.
    const valErr = validationErrorBodySchema.safeParse(raw);
    if (valErr.success) {
      serverCode = valErr.data.code;
      const issueMsg =
        valErr.data.issues !== undefined
          ? formatHubValidationIssues(valErr.data.issues)
          : undefined;
      serverMessage =
        issueMsg !== undefined && issueMsg.length > 0
          ? `${valErr.data.message} (${issueMsg})`
          : valErr.data.message;
    } else {
      const hubErr = hubErrorBodySchema.safeParse(raw);
      if (hubErr.success) {
        serverCode = hubErr.data.code;
        serverMessage = hubErr.data.message;
      }
    }
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      return createAbortedFailure(baseUrl);
    }
    // Response may not contain a JSON body.
  }

  const serverCodeField = serverCode !== undefined ? { serverCode } : {};

  if (response.status === 401) {
    return {
      kind: "failure",
      code: "UNAUTHORIZED",
      ...serverCodeField,
      statusCode: 401,
      message: `Hub authentication failed at '${baseUrl}' (HTTP 401): ${serverMessage ?? "Missing or invalid read token."} Provide a valid --token or STAR_HUB_READ_TOKEN.`,
    };
  }
  if (response.status === 403) {
    return {
      kind: "failure",
      code: "FORBIDDEN",
      ...serverCodeField,
      statusCode: 403,
      message: `Hub access forbidden at '${baseUrl}' (HTTP 403): ${serverMessage ?? "Token lacks read-only permissions."} Use a read-only token (--token or STAR_HUB_READ_TOKEN), not an ingest token.`,
    };
  }
  if (response.status === 404) {
    return {
      kind: "failure",
      code: "NOT_FOUND",
      ...serverCodeField,
      statusCode: 404,
      message: serverMessage ?? "Requested resource was not found on the Hub.",
    };
  }
  if (response.status === 409) {
    return {
      kind: "failure",
      code:
        serverCode === "TOOL_CALL_TURN_MISMATCH"
          ? "TOOL_CALL_TURN_MISMATCH"
          : "CONFLICT",
      ...serverCodeField,
      statusCode: 409,
      message:
        serverMessage ??
        `Hub rejected request due to conflict (HTTP 409)${serverCode ? ` [${serverCode}]` : ""}.`,
    };
  }
  if (response.status === 422) {
    return {
      kind: "failure",
      code: "UNPROCESSABLE_ENTITY",
      ...serverCodeField,
      statusCode: 422,
      message:
        serverMessage ??
        "Hub cannot serve inline content for an external reference.",
    };
  }
  if (response.status === 400) {
    return {
      kind: "failure",
      code: "BAD_REQUEST",
      ...serverCodeField,
      statusCode: 400,
      message:
        serverMessage ??
        `Hub rejected query parameters (HTTP 400)${serverCode ? ` [${serverCode}]` : ""}.`,
    };
  }
  return {
    kind: "failure",
    code: "HTTP_ERROR",
    ...serverCodeField,
    statusCode: response.status,
    message:
      serverMessage ??
      `Hub at '${baseUrl}' returned unexpected HTTP status ${String(response.status)}.`,
  };
}
