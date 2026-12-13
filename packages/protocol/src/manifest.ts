/**
 * Declares built module paths exposed through `@star/protocol/dist/*` so
 * downstream packages vendor protocol build artifacts strictly via declared exports.
 */
export const protocolBuildManifest = {
  entry: "index.js",
  modules: [
    "catalog",
    "diagnostics",
    "identifiers",
    "index",
    "manifest",
    "milestone",
    "rpc-payloads",
    "session",
    "sha256",
    "target",
    "transcript",
    "usage",
    "workspace",
  ],
} as const;

export type ProtocolBuildManifest = typeof protocolBuildManifest;
