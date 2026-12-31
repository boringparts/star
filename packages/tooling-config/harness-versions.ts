/**
 * Single source of truth for pinned external coding harness versions verified by
 * Heavy Check (`test:harnesses`) and CI workflows.
 */
export const pinnedHarnessVersions = {
  codex: {
    npmPackage: "@openai/codex",
    version: "0.180.0",
  },
  opencode: {
    npmPackage: "@opencode/cli",
    version: "2.7.0",
  },
  mcode: {
    npmPackage: "@minimax-ai/code",
    version: "0.9.4",
  },
  agy: {
    version: "1.6.6",
    linuxAmd64ArchiveUrl:
      "https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.6-5246849309868032/linux-x64/cli_linux_x64.tar.gz",
    linuxAmd64Sha512:
      "c094bc26f28e5fe1808ad9dc68362cb1e3d3baa02ddbc7431da85aee76a240887556cb34f412810cc953851b32e5cb9667013795d574b1bcfbb637c89f49c96a",
    archiveBinaryName: "antigravity",
  },
} as const;
