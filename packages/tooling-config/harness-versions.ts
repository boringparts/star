/**
 * Single source of truth for pinned external coding harness versions verified by
 * Heavy Check (`test:harnesses`) and CI workflows.
 */
export const pinnedHarnessVersions = {
  codex: {
    npmPackage: "@openai/codex",
    version: "0.177.0",
  },
  opencode: {
    npmPackage: "@opencode/cli",
    version: "2.4.5",
  },
} as const;
