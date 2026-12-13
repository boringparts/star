import { createHash, timingSafeEqual } from "node:crypto";

import type { HubErrorBody } from "@star/protocol";
import type { MiddlewareHandler, TypedResponse } from "hono";
import type { BlankEnv, BlankInput } from "hono/types";

function sha256Digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function tokensEqual(left: string, right: string): boolean {
  return timingSafeEqual(sha256Digest(left), sha256Digest(right));
}

function extractBearerToken(
  headerValue: string | undefined,
): string | undefined {
  if (headerValue === undefined) {
    return undefined;
  }
  const match = /^Bearer\s+(\S+)\s*$/iu.exec(headerValue);
  return match?.[1];
}

export type HubAuthMiddleware = MiddlewareHandler<
  BlankEnv,
  string,
  BlankInput,
  Response & TypedResponse<HubErrorBody, 401 | 403, "json">
>;

/**
 * Enforces strict separation between node ingest tokens (`STAR_HUB_INGEST_TOKEN`)
 * and observer read-only tokens (`STAR_HUB_READ_TOKEN`), returning `401` for
 * missing/invalid credentials and `403` when the wrong role token is presented.
 */
export function createTokenAuthMiddleware(options: {
  readonly requiredRole: "ingest" | "read";
  readonly ingestToken: string;
  readonly readToken: string;
}): HubAuthMiddleware {
  return async (context, next) => {
    const token = extractBearerToken(context.req.header("authorization"));
    if (token === undefined) {
      return context.json(
        {
          code: "UNAUTHORIZED",
          message: "Missing or malformed Authorization Bearer token.",
        },
        401,
      );
    }

    const expectedToken =
      options.requiredRole === "ingest"
        ? options.ingestToken
        : options.readToken;
    const wrongRoleToken =
      options.requiredRole === "ingest"
        ? options.readToken
        : options.ingestToken;

    if (tokensEqual(token, expectedToken)) {
      await next();
      return undefined;
    }

    if (tokensEqual(token, wrongRoleToken)) {
      return context.json(
        {
          code: "FORBIDDEN",
          message:
            options.requiredRole === "ingest"
              ? "Read-only token is not permitted to access ingest endpoints."
              : "Ingest token is not permitted to access read-only endpoints.",
        },
        403,
      );
    }

    return context.json(
      {
        code: "UNAUTHORIZED",
        message: "Invalid Authorization Bearer token.",
      },
      401,
    );
  };
}
