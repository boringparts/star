import path from "node:path";
import { fileURLToPath } from "node:url";

import { protocolBuildManifest } from "@star/protocol/manifest";
import { vendorProtocolIntoDist } from "@star/tooling-config/postbuild";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
vendorProtocolIntoDist({
  pkgDir,
  entryModule: protocolBuildManifest.entry,
  moduleBasenames: protocolBuildManifest.modules,
  subpaths: protocolBuildManifest.subpaths,
  resolveDistFilePath: (relPath) =>
    fileURLToPath(import.meta.resolve(`@star/protocol/dist/${relPath}`)),
});
