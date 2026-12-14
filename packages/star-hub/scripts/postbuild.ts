import { readdirSync, rmSync } from "node:fs";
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

// Pure CLI package has no library exports; strip vendored protocol declarations so no .d.ts files ship.
const vendoredProtocolDir = path.join(pkgDir, "dist", "_protocol");
for (const entry of readdirSync(vendoredProtocolDir, {
  recursive: true,
  withFileTypes: true,
})) {
  if (
    entry.isFile() &&
    (entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.ts.map"))
  ) {
    rmSync(path.join(entry.parentPath, entry.name), { force: true });
  }
}
