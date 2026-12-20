/**
 * Declares built module paths exposed through `@star/protocol/dist/*` so
 * downstream packages vendor protocol build artifacts strictly via declared exports.
 */
export const protocolBuildManifest = {
  entry: "index.js",
  modules: [
    "archive-fact",
    "catalog",
    "diagnostics",
    "export",
    "identifiers",
    "index",
    "manifest",
    "milestone",
    "node/export-delivery",
    "rpc-payloads",
    "session",
    "sha256",
    "target",
    "tickets",
    "transcript",
    "usage",
    "workspace",
  ],
  subpaths: {
    "export-delivery": "node/export-delivery.js",
  },
} as const;

export type ProtocolBuildManifest = typeof protocolBuildManifest;
