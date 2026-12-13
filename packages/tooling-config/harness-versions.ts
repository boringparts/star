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
    version: "1.5.30",
    linuxAmd64ArchiveUrl:
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.30-6546581994995712/linux-x64/cli_linux_x64.tar.gz",
    linuxAmd64Sha512:
      "de52a594377781005cf96e28736e15f9e198abec6c473a366ada3c96072798d37a6327c8af4e6297e9bada5f3a1419c686588d85d09ac59a38335525d99dc868",
    archiveBinaryName: "antigravity",
  },
} as const;
