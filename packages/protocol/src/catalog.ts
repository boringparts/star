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
  harnesses: z.array(harnessHealthSchema),
  models: z.array(catalogModelSchema),
});
export type RawCatalog = z.output<typeof rawCatalogSchema>;
