/** HTTP response header carrying the Hub archive protocol generation. */
export const HUB_ARCHIVE_PROTOCOL_HEADER = "x-star-archive-protocol" as const;

/** Archive protocol generation served by Hub `/api/v2` endpoints. */
export const HUB_ARCHIVE_PROTOCOL_VERSION = "2" as const;

export type HubProtocolVerificationResult =
  | {
      readonly ok: true;
      readonly version: typeof HUB_ARCHIVE_PROTOCOL_VERSION;
    }
  | {
      readonly ok: false;
      readonly code: "HUB_PROTOCOL_MISSING" | "HUB_PROTOCOL_MISMATCH";
      readonly actualVersion?: string;
      readonly message: string;
    };

function readProtocolHeaderValue(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (headers instanceof Headers) {
    const value = headers.get(HUB_ARCHIVE_PROTOCOL_HEADER);
    return value === null ? undefined : value;
  }
  const matches: string[] = [];
  for (const [key, value] of Object.entries(headers)) {
    if (
      key.toLowerCase() === HUB_ARCHIVE_PROTOCOL_HEADER &&
      value !== undefined
    ) {
      matches.push(value);
    }
  }
  if (matches.length === 0) {
    return undefined;
  }
  return matches.join(", ");
}

/**
 * Verifies that a Hub HTTP response carries an exact `X-Star-Archive-Protocol: 2`
 * header before callers parse receipts, streams, or error bodies. Distinguishes
 * missing/empty headers from unsupported or multi-valued versions.
 */
export function verifyHubArchiveProtocolHeader(
  headers: Headers | Readonly<Record<string, string | undefined>>,
): HubProtocolVerificationResult {
  const raw = readProtocolHeaderValue(headers);
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) {
    return {
      ok: false,
      code: "HUB_PROTOCOL_MISSING",
      message: `Missing required 'X-Star-Archive-Protocol: ${HUB_ARCHIVE_PROTOCOL_VERSION}' response header. Verify the Hub URL and upgrade the Hub to archive protocol v${HUB_ARCHIVE_PROTOCOL_VERSION}.`,
    };
  }
  if (trimmed !== HUB_ARCHIVE_PROTOCOL_VERSION) {
    return {
      ok: false,
      code: "HUB_PROTOCOL_MISMATCH",
      actualVersion: trimmed,
      message: `Unsupported 'X-Star-Archive-Protocol' response header value '${trimmed}' (expected '${HUB_ARCHIVE_PROTOCOL_VERSION}'). Verify the Hub URL and upgrade the Hub to archive protocol v${HUB_ARCHIVE_PROTOCOL_VERSION}.`,
    };
  }
  return { ok: true, version: HUB_ARCHIVE_PROTOCOL_VERSION };
}
