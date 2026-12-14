import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

const protocolImportPattern =
  /(from\s+|import\s*\(\s*|import\s+)(["'])@star\/protocol(?:\/([^"']+))?\2/gu;
const relativeTsImportPattern =
  /(from\s+|import\s*\(\s*|import\s+)(["'])(\.\.?\/[^"']+?)\.ts\2/gu;

export type ProtocolVendorOptions = {
  readonly pkgDir: string;
  readonly entryModule: string;
  readonly moduleBasenames: readonly string[];
  readonly subpaths?: Readonly<Record<string, string>>;
  readonly resolveDistFilePath: (distRelativePath: string) => string;
  readonly executableBins?: readonly string[];
};

function rewriteRelativeDtsImports(source: string): string {
  return source.replace(
    relativeTsImportPattern,
    (match, prefix: string, quote: string, target: string) =>
      target.endsWith(".d") ? match : `${prefix}${quote}${target}.js${quote}`,
  );
}

function rewriteDistImports(
  dir: string,
  vendorRoot: string,
  entryModule: string,
  subpaths: Readonly<Record<string, string>>,
): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      rewriteDistImports(fullPath, vendorRoot, entryModule, subpaths);
      continue;
    }
    const isJs = entry.name.endsWith(".js");
    const isDts = entry.name.endsWith(".d.ts");
    if (!isJs && !isDts) {
      continue;
    }
    const source = readFileSync(fullPath, "utf8");
    const inVendorDir =
      fullPath === vendorRoot ||
      fullPath.startsWith(`${vendorRoot}${path.sep}`);
    let rewritten = source;

    if (!inVendorDir && rewritten.includes("@star/protocol")) {
      rewritten = rewritten.replace(
        protocolImportPattern,
        (
          _match,
          prefix: string,
          quote: string,
          subpath: string | undefined,
        ) => {
          let targetRel = entryModule;
          if (subpath !== undefined) {
            const mapped = subpaths[subpath];
            if (mapped === undefined) {
              throw new Error(
                `Undeclared @star/protocol subpath '@star/protocol/${subpath}' referenced from ${fullPath}`,
              );
            }
            targetRel = mapped;
          }
          const targetFile = path.join(vendorRoot, targetRel);
          let rel = path
            .relative(path.dirname(fullPath), targetFile)
            .split(path.sep)
            .join("/");
          if (!rel.startsWith(".")) {
            rel = `./${rel}`;
          }
          return `${prefix}${quote}${rel}${quote}`;
        },
      );
    }

    if (isDts) {
      rewritten = rewriteRelativeDtsImports(rewritten);
    }

    if (rewritten !== source) {
      writeFileSync(fullPath, rewritten, "utf8");
    }
  }
}

/**
 * Vendors declared `@star/protocol` build artifacts into `./dist/_protocol` and
 * rewrites `@star/protocol` specifiers (including declared subpaths) so
 * standalone CLI tarballs run without workspace symlinks.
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
      const outDts = path.join(vendorDir, dtsRel);
      mkdirSync(path.dirname(outDts), { recursive: true });
      writeFileSync(outDts, dtsCode, "utf8");
    } catch {
      // Runtime execution only requires .js; .d.ts sidecar is best-effort.
    }
  }

  const subpaths = options.subpaths ?? {};
  for (const [subpath, targetRel] of Object.entries(subpaths)) {
    const vendoredTarget = path.join(vendorDir, targetRel);
    if (!existsSync(vendoredTarget)) {
      throw new Error(
        `Configured @star/protocol subpath '${subpath}' targets missing vendored file '${targetRel}'.`,
      );
    }
  }

  rewriteDistImports(distDir, vendorDir, options.entryModule, subpaths);

  if (process.platform !== "win32") {
    for (const binFile of options.executableBins ?? ["cli.js"]) {
      chmodSync(path.join(distDir, binFile), 0o755);
    }
  }
}
