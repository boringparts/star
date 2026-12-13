import { chmodSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { vendorProtocolIntoDist } from "@star/tooling-config/vendor-protocol";

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
vendorProtocolIntoDist(pkgDir, import.meta.resolve("@star/protocol"));
if (process.platform !== "win32") {
  chmodSync(path.join(pkgDir, "dist", "cli.js"), 0o755);
}
