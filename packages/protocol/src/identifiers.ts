import { z } from "zod";

export const urlSafeIdSchema = z
  .string()
  .regex(
    /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*|\.[A-Za-z0-9_-][A-Za-z0-9._-]*|\.\.[A-Za-z0-9._-]+)$/u,
    "Identifier must contain only URL-safe [A-Za-z0-9._-] characters and must not be '.' or '..'.",
  );

export const sessionIdSchema = urlSafeIdSchema;
export const turnIdSchema = urlSafeIdSchema;
export const entryIdSchema = urlSafeIdSchema;
export const toolCallIdSchema = z.string().min(1);
export const milestoneIdSchema = urlSafeIdSchema;
export const attachmentIdSchema = urlSafeIdSchema;
export const ledgerIdSchema = urlSafeIdSchema;
export const snapshotIdSchema = urlSafeIdSchema;
export const nodeIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(
    /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*|\.[A-Za-z0-9_-][A-Za-z0-9._-]*|\.\.[A-Za-z0-9._-]+)$/u,
    "Node ID must be 1-128 characters containing only [A-Za-z0-9._-] and must not be '.' or '..'.",
  );
export const requestIdSchema = z.string().trim().min(1).max(256);

export const isoTimestampSchema = z.iso.datetime({
  offset: true,
  error:
    "Invalid ISO-8601 timestamp: must include an explicit timezone offset ('Z' or '±HH:MM', e.g. '2026-12-20T00:00:00Z').",
});
