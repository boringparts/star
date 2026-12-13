import { z } from "zod";

export const knownHarnessValues = [
  "codex",
  "agy",
  "opencode",
  "mcode",
] as const;
export const knownHarnessSchema = z.enum(knownHarnessValues);
export type KnownHarness = z.output<typeof knownHarnessSchema>;

/** Non-empty harness identifier; kept open to avoid leaking test harnesses into CLI help choices. */
export const harnessSchema = z.string().min(1);
export const providerSchema = z.string().min(1);
export const modelSchema = z.string().min(1);
export const effortSchema = z.string().min(1);

export const executionTargetSchema = z.object({
  harness: harnessSchema,
  model: modelSchema,
  effort: effortSchema.optional(),
});
export type ExecutionTarget = z.output<typeof executionTargetSchema>;

export const effortSelectionSchema = z.enum(["explicit", "harness_default"]);
export type EffortSelection = z.output<typeof effortSelectionSchema>;

export const observedTargetSchema = z.object({
  harnessVersion: z.string().min(1).optional(),
  provider: providerSchema.optional(),
  model: modelSchema.optional(),
  effort: effortSchema.optional(),
  nativeSessionId: z.string().min(1).optional(),
});
export type ObservedTarget = z.output<typeof observedTargetSchema>;

/** Compares two execution targets strictly by harness, native model ID, and effort. */
export function executionTargetsEqual(
  left: ExecutionTarget,
  right: ExecutionTarget,
): boolean {
  return (
    left.harness === right.harness &&
    left.model === right.model &&
    (left.effort ?? undefined) === (right.effort ?? undefined)
  );
}
