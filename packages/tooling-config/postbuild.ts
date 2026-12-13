import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const protocolImportPattern =
  /(from\s+["']|import\s*\(\s*["']|import\s+["'])@star\/protocol(["'])/gu;

export type ProtocolVendorOptions = {
  readonly pkgDir: string;
  readonly entryModule: string;
  readonly moduleBasenames: readonly string[];
  readonly resolveDistFilePath: (distRelativePath: string) => string;
  readonly executableBins?: readonly string[];
};

function rewriteDistImports(
  dir: string,
  vendorEntry: string,
  vendorRoot: string,
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (fullPath === vendorRoot) {
      continue;
    }
    if (entry.isDirectory()) {
      rewriteDistImports(fullPath, vendorEntry, vendorRoot);
      continue;
    }
    if (!entry.name.endsWith(".js") && !entry.name.endsWith(".d.ts")) {
      continue;
    }
    const source = readFileSync(fullPath, "utf8");
    if (!source.includes("@star/protocol")) {
      continue;
    }
    let rel = path
      .relative(path.dirname(fullPath), vendorEntry)
      .split(path.sep)
      .join("/");
    if (!rel.startsWith(".")) {
      rel = `./${rel}`;
    }
    writeFileSync(
      fullPath,
      source.replace(protocolImportPattern, `$1${rel}$2`),
      "utf8",
    );
  }
}

/**
 * Vendors declared `@star/protocol` build artifacts into `./dist/_protocol` and
 * rewrites `@star/protocol` specifiers so standalone CLI tarballs run without workspace symlinks.
 */
export function vendorProtocolIntoDist(options: ProtocolVendorOptions): void {
  const distDir = path.join(options.pkgDir, "dist");
  const vendorDir = path.join(distDir, "_protocol");
  rmSync(vendorDir, { recursive: true, force: true });
  mkdirSync(vendorDir, { recursive: true });

  for (const basename of options.moduleBasenames) {
    const jsRel = `${basename}.js`;
    const outJs = path.join(vendorDir, jsRel);
    mkdirSync(path.dirname(outJs), { recursive: true });
    writeFileSync(
      outJs,
      readFileSync(options.resolveDistFilePath(jsRel), "utf8"),
      "utf8",
    );

    const dtsRel = `${basename}.d.ts`;
    try {
      const dtsCode = readFileSync(options.resolveDistFilePath(dtsRel), "utf8");
      writeFileSync(path.join(vendorDir, dtsRel), dtsCode, "utf8");
    } catch {
      // Runtime execution only requires .js; .d.ts sidecar is best-effort.
    }
  }

  rewriteDistImports(
    distDir,
    path.join(vendorDir, options.entryModule),
    vendorDir,
  );

  if (process.platform !== "win32") {
    for (const binFile of options.executableBins ?? ["cli.js"]) {
      chmodSync(path.join(distDir, binFile), 0o755);
    }
  }
}
