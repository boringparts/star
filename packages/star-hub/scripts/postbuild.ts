import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const relativeJsPattern =
  /(from\s+["']|import\s*\(\s*["']|import\s+["'])(\.\.?(?:\/[^"']+)?)["']/gu;
const protocolImportPattern =
  /(from\s+["']|import\s*\(\s*["']|import\s+["'])@star\/protocol(["'])/gu;

function collectModules(
  entryUrl: URL,
  baseDirUrl: URL,
  visited = new Map<string, string>(),
): ReadonlyMap<string, string> {
  const relPath = entryUrl.href.slice(baseDirUrl.href.length);
  if (visited.has(relPath)) return visited;
  const code = readFileSync(fileURLToPath(entryUrl), "utf8");
  visited.set(relPath, code);
  for (const match of code.matchAll(relativeJsPattern)) {
    const specifier = match[2];
    if (specifier !== undefined && specifier.endsWith(".js")) {
      collectModules(new URL(specifier, entryUrl), baseDirUrl, visited);
    }
  }
  return visited;
}

function rewriteDistImports(
  dir: string,
  vendorEntry: string,
  vendorRoot: string,
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (fullPath === vendorRoot) continue;
    if (entry.isDirectory()) {
      rewriteDistImports(fullPath, vendorEntry, vendorRoot);
      continue;
    }
    if (!entry.name.endsWith(".js") && !entry.name.endsWith(".d.ts")) continue;
    const source = readFileSync(fullPath, "utf8");
    if (!source.includes("@star/protocol")) continue;
    let rel = path
      .relative(path.dirname(fullPath), vendorEntry)
      .split(path.sep)
      .join("/");
    if (!rel.startsWith(".")) rel = `./${rel}`;
    writeFileSync(
      fullPath,
      source.replace(protocolImportPattern, `$1${rel}$2`),
      "utf8",
    );
  }
}

/**
 * Bundles built `@star/protocol` files into `./dist/_protocol` and rewrites
 * `@star/protocol` imports in `./dist` so `@star/star-hub` can be packed standalone.
 */
function vendorProtocolIntoDist(
  pkgDir: string,
  resolvedEntryUrl: string,
): void {
  const entryUrl = new URL(resolvedEntryUrl);
  const baseDirUrl = new URL("./", entryUrl);
  const distDir = path.join(pkgDir, "dist");
  const vendorDir = path.join(distDir, "_protocol");
  rmSync(vendorDir, { recursive: true, force: true });

  for (const [relJs, jsCode] of collectModules(entryUrl, baseDirUrl)) {
    const outJs = path.join(vendorDir, relJs);
    mkdirSync(path.dirname(outJs), { recursive: true });
    writeFileSync(outJs, jsCode, "utf8");
    const relDts = relJs.replace(/\.js$/u, ".d.ts");
    try {
      const dtsCode = readFileSync(
        fileURLToPath(new URL(relDts, baseDirUrl)),
        "utf8",
      );
      writeFileSync(path.join(vendorDir, relDts), dtsCode, "utf8");
    } catch {
      // Runtime execution only requires .js; .d.ts sidecar is best-effort.
    }
  }
  const entryRel = entryUrl.href.slice(baseDirUrl.href.length);
  rewriteDistImports(distDir, path.join(vendorDir, entryRel), vendorDir);
}

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
vendorProtocolIntoDist(pkgDir, import.meta.resolve("@star/protocol"));
if (process.platform !== "win32") {
  chmodSync(path.join(pkgDir, "dist", "cli.js"), 0o755);
}
