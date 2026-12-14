import { z } from "zod";

import { isoTimestampSchema, nodeIdSchema } from "./identifiers.ts";
import {
  effortSchema,
  harnessSchema,
  modelSchema,
  providerSchema,
} from "./target.ts";

export const harnessHealthStatusSchema = z.enum([
  "ready",
  "not_found",
  "spawn_failed",
  "auth_failed",
  "protocol_error",
]);
export type HarnessHealthStatus = z.output<typeof harnessHealthStatusSchema>;

export const harnessHealthSchema = z.strictObject({
  harness: harnessSchema,
  status: harnessHealthStatusSchema,
  version: z.string().min(1).optional(),
  command: z.string().min(1).optional(),
  message: z.string().optional(),
  observedAt: isoTimestampSchema,
});
export type HarnessHealth = z.output<typeof harnessHealthSchema>;

export const catalogModelSchema = z.strictObject({
  harness: harnessSchema,
  model: modelSchema,
  provider: providerSchema.optional(),
  displayName: z.string().min(1).optional(),
  supportedEfforts: z.array(effortSchema),
  defaultEffort: effortSchema.optional(),
  enabled: z.boolean(),
  observedAt: isoTimestampSchema,
});
export type CatalogModel = z.output<typeof catalogModelSchema>;

export const rawCatalogSchema = z.strictObject({
  nodeId: nodeIdSchema,
  observedAt: isoTimestampSchema,
  observedCwd: z.string().min(1).optional(),
  harnesses: z.array(harnessHealthSchema),
  models: z.array(catalogModelSchema),
});
export type RawCatalog = z.output<typeof rawCatalogSchema>;

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareObservationInstants(left: string, right: string): number {
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs)) {
    return leftMs - rightMs;
  }
  if (Number.isFinite(leftMs) !== Number.isFinite(rightMs)) {
    return Number.isFinite(leftMs) ? 1 : -1;
  }
  return compareStrings(left, right);
}

/**
 * Merges harness health observations from a node's catalog and diagnostics
 * snapshots into a deduplicated list sorted deterministically by `harness`.
 * Newer observation instants win; equal instants (across timezone formats)
 * resolve in favor of `diagHarnesses`.
 */
export function mergeNodeHarnesses(
  catalogHarnesses: readonly HarnessHealth[],
  diagHarnesses: readonly HarnessHealth[],
): HarnessHealth[] {
  const byHarness = new Map<string, HarnessHealth>();
  for (const candidate of [...catalogHarnesses, ...diagHarnesses]) {
    const existing = byHarness.get(candidate.harness);
    if (
      existing === undefined ||
      compareObservationInstants(candidate.observedAt, existing.observedAt) >= 0
    ) {
      byHarness.set(candidate.harness, candidate);
    }
  }
  return [...byHarness.values()].toSorted((left, right) =>
    compareStrings(left.harness, right.harness),
  );
}
