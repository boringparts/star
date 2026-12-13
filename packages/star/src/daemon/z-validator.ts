import type { Env, MiddlewareHandler, ValidationTargets } from "hono";
import { validator } from "hono/validator";
import type { z } from "zod";

export type ValidationErrorBody = {
  readonly code: "INVALID_CONTENT_TYPE" | "VALIDATION_ERROR";
  readonly message: string;
  readonly issues?: readonly {
    readonly path: readonly string[];
    readonly message: string;
  }[];
};

/**
 * Hono validation middleware wrapping Zod 4 schemas while closing Hono's
 * empty-body fallback when JSON requests omit `Content-Type: application/json`.
 */
export function zValidator<
  Target extends keyof ValidationTargets,
  Schema extends z.ZodType,
  E extends Env = Env,
  P extends string = string,
>(
  target: Target,
  schema: Schema,
): MiddlewareHandler<
  E,
  P,
  {
    in: { [K in Target]: z.input<Schema> };
    out: { [K in Target]: z.output<Schema> };
  }
> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Binds Zod input/output types into Hono's route schema for hc<DaemonApi> inference.
  return validator(target, (value, context) => {
    if (target === "json") {
      const contentType = context.req.header("content-type") ?? "";
      if (!/^application\/([\w.-]+\+)?json\b/iu.test(contentType)) {
        return context.json(
          {
            code: "INVALID_CONTENT_TYPE" as const,
            message: "Expected application/json request body.",
          },
          400,
        );
      }
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) {
      return context.json(
        {
          code: "VALIDATION_ERROR" as const,
          message: "Request validation failed.",
          issues: parsed.error.issues.map((issue) => ({
            path: issue.path.map(String),
            message: issue.message,
          })),
        },
        400,
      );
    }
    return parsed.data;
  }) as unknown as MiddlewareHandler<
    E,
    P,
    {
      in: { [K in Target]: z.input<Schema> };
      out: { [K in Target]: z.output<Schema> };
    }
  >;
}
