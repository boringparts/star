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
  mcode: {
    npmPackage: "@minimax-ai/code",
    version: "0.8.8",
  },
  agy: {
    installScriptUrl: "https://antigravity.google/cli/install.sh",
    version: "1.5.30",
  },
} as const;
