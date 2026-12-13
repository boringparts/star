import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  defineRule,
  type RuleContext,
  type DiagnosticLocation,
  type SyntaxRef,
} from "@boringparts/verule";

const fileSystemDeclaration =
  /(?:^|\/)@types\/node\/fs(?:\/promises)?\.d\.ts$/u;
const pathDeclaration =
  /(?:^|\/)@types\/node\/path(?:\/(?:posix|win32))?\.d\.ts$/u;
const urlDeclaration = /(?:^|\/)@types\/node\/url\.d\.ts$/u;
const workspaceBase = "/__verule_workspace__";

// These APIs take a FileHandle or file descriptor, or do not take a path at all.
const descriptorOperations =
  /^(?:read|readv|write|writev|close|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes)(?:Sync)?$/u;
const twoPathOperations = /^(?:copyFile|cp|link|rename)(?:Sync)?$/u;

type PathValue = string | URL;

type StaticPath = {
  readonly value: PathValue;
  readonly moduleRelative: boolean;
};

function filePath(value: PathValue | undefined): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (value?.protocol === "file:") {
    try {
      return fileURLToPath(value);
    } catch {
      // A malformed file URL has no filesystem destination.
    }
  }
  return undefined;
}

function literalText(text: string): string | undefined {
  if (!/^["'`][^\\]*["'`]$/su.test(text) || text[0] !== text.at(-1)) {
    return undefined;
  }
  const value = text.slice(1, -1);
  return text.startsWith("`") && value.includes("${") ? undefined : value;
}

async function parameterArguments(
  ctx: RuleContext,
  name: string,
  location: DiagnosticLocation,
): Promise<readonly SyntaxRef[]> {
  const functions = await ctx.findSyntax({
    files: [location.file],
    kinds: [
      "FunctionDeclaration",
      "FunctionExpression",
      "MethodDeclaration",
      "ArrowFunction",
    ],
    range: {
      file: location.file,
      start: location.start,
      end: location.end,
      match: "intersects",
    },
  });
  const containing = functions
    .filter(
      (candidate) =>
        candidate.location.start <= location.start &&
        candidate.location.end >= location.end,
    )
    .toSorted((left, right) => right.location.start - left.location.start)[0];
  if (containing === undefined) {
    return [];
  }
  const [resolved] = await ctx.resolveDeclarations([containing.ref]);
  const declaration = resolved?.declaration;
  if (declaration == null) {
    return [];
  }
  const [callers] = await ctx.callersOf([declaration]);
  return (
    callers?.callSites.flatMap((call) =>
      call.parameterBindings
        .filter((binding) => binding.parameterName === name)
        .map((binding) => binding.argument),
    ) ?? []
  );
}

async function returnedPath(
  ctx: RuleContext,
  call: SyntaxRef,
  visiting: ReadonlySet<string>,
): Promise<StaticPath | undefined> {
  const [resolved] = await ctx.resolveImplementations([call]);
  const implementation =
    resolved?.status === "resolved" ? resolved.implementation : undefined;
  if (!implementation || !ctx.project.sourceFiles.includes(implementation.file))
    return undefined;
  const [body] = await ctx.syntaxOf([implementation.declaration], {
    select: { body: true },
  });
  if (!body?.body) return undefined;
  const [node] = await ctx.syntaxOf([body.body], {
    select: { kind: true, location: true },
  });
  if (node?.kind !== "Block") return staticPath(ctx, body.body, visiting);
  if (!node.location) return undefined;
  const returns = await ctx.findSyntax({
    kinds: ["ReturnStatement"],
    range: node.location,
  });
  if (returns.length !== 1) return undefined;
  const [returned] = await ctx.syntaxOf(
    returns.map(({ ref }) => ref),
    { select: { expression: true } },
  );
  return returned?.expression
    ? staticPath(ctx, returned.expression, visiting)
    : undefined;
}

async function staticPath(
  ctx: RuleContext,
  target: SyntaxRef,
  visiting: ReadonlySet<string> = new Set(),
): Promise<StaticPath | undefined> {
  if (visiting.has(target.handleId)) {
    return undefined;
  }
  const [node] = await ctx.syntaxOf([target], {
    select: {
      kind: true,
      text: true,
      location: true,
      expression: true,
      arguments: true,
    },
  });
  if (node?.text == null || node.location === null) {
    return undefined;
  }
  const next = new Set(visiting).add(target.handleId);
  const text = node.text.trim();
  if (/^import\s*\.\s*meta\s*\.\s*(?:url|dirname|filename)$/u.test(text)) {
    const filename = path.posix.join(workspaceBase, node.location.file);
    if (text.endsWith("url")) {
      return { value: pathToFileURL(filename), moduleRelative: true };
    }
    return {
      value: text.endsWith("dirname") ? path.posix.dirname(filename) : filename,
      moduleRelative: true,
    };
  }
  if (node.kind === "StringLiteral" || text.startsWith("`")) {
    const value = literalText(text);
    return value === undefined ? undefined : { value, moduleRelative: false };
  }
  if (node.kind === "Identifier") {
    const [binding] = await ctx.resolveDeclarations([target], {
      select: { syntax: true, kind: true, name: true, location: true },
    });
    if (
      binding?.kind === "Parameter" &&
      binding.name !== null &&
      binding.location !== null
    ) {
      const args = await parameterArguments(
        ctx,
        binding.name,
        binding.location,
      );
      const paths = await Promise.all(
        args.map((argument) => staticPath(ctx, argument, next)),
      );
      const [first] = paths;
      if (
        first !== undefined &&
        paths.every(
          (candidate) =>
            candidate?.moduleRelative === first.moduleRelative &&
            String(candidate.value) === String(first.value),
        )
      ) {
        return first;
      }
    }
    if (binding?.kind === "VariableDeclaration" && binding.syntax !== null) {
      const [declaration] = await ctx.syntaxOf([binding.syntax], {
        select: { initializer: true },
      });
      // A plain variable declaration has no const/let marker; do not assume mutable values are invariant.
      if (declaration?.initializer != null) {
        const { results } = await ctx.valuePropagation({
          from: declaration.initializer,
          to: target,
        });
        if (results.some((result) => result.status === "proved")) {
          return staticPath(ctx, declaration.initializer, next);
        }
      }
    }
    return undefined;
  }
  if (
    node.kind === "PropertyAccessExpression" &&
    node.expression != null &&
    text.endsWith(".pathname")
  ) {
    const receiver = await staticPath(ctx, node.expression, next);
    if (receiver?.value instanceof URL) {
      return {
        value: receiver.value.pathname,
        moduleRelative: receiver.moduleRelative,
      };
    }
  }
  if (node.kind !== "CallExpression" && node.kind !== "NewExpression") {
    return undefined;
  }
  const [callee] = await ctx.resolveDeclarations([target], {
    select: { name: true, location: true },
  });
  const api = callee?.location?.file ?? "";
  const name = callee?.name;
  const knownUrl =
    urlDeclaration.test(api) ||
    (name === "URL" && api === "bundled:/libs/lib.dom.d.ts");
  if (!pathDeclaration.test(api) && !knownUrl) {
    return node.kind === "CallExpression"
      ? returnedPath(ctx, target, next)
      : undefined;
  }
  const paths = await Promise.all(
    node.arguments.map((argument) => staticPath(ctx, argument, next)),
  );
  if (paths.some((candidate) => candidate === undefined)) {
    return undefined;
  }
  const moduleRelative = paths.some(
    (candidate) => candidate?.moduleRelative === true,
  );
  const args = paths.flatMap((candidate) =>
    candidate === undefined ? [] : [candidate.value],
  );
  const [first, second] = args;
  if (knownUrl) {
    if (name === "fileURLToPath" && first instanceof URL) {
      const value = filePath(first);
      return value === undefined ? undefined : { value, moduleRelative };
    }
    if (name === "URL" && typeof first === "string" && second instanceof URL) {
      return URL.canParse(first, second)
        ? {
            value: new URL(first, second),
            moduleRelative:
              moduleRelative && !/^(?:\/|[a-z][a-z\d+.-]*:)/iu.test(first),
          }
        : undefined;
    }
    return undefined;
  }
  const components = args.filter(
    (arg): arg is string => typeof arg === "string",
  );
  if (components.length !== args.length) {
    return undefined;
  }
  if (name === "dirname" && typeof first === "string") {
    return { value: path.posix.dirname(first), moduleRelative };
  }
  if (name === "join") {
    return { value: path.posix.join(...components), moduleRelative };
  }
  if (name === "resolve") {
    const absolute = components.findLastIndex((component) =>
      path.posix.isAbsolute(component),
    );
    const value =
      absolute < 0
        ? path.posix.join(...components)
        : path.posix.resolve(...components.slice(absolute));
    return {
      value,
      moduleRelative: absolute >= 0 && paths[absolute]?.moduleRelative === true,
    };
  }
  return undefined;
}

export const packageFsBoundary = defineRule({
  id: "package-fs-boundary",
  description:
    "Keep statically resolved filesystem paths inside their owning package.",
  async run(ctx) {
    const directory = path.posix.dirname(ctx.project.configFile);
    if (directory === ".") {
      return;
    }
    const files = ctx.project.sourceFiles.filter((file) =>
      file.startsWith(`${directory}/`),
    );
    const calls = await ctx.findSyntax({ files, kinds: ["CallExpression"] });
    const declarations = await ctx.resolveDeclarations(
      calls.map(({ ref }) => ref),
      { select: { name: true, location: true } },
    );
    for (const [index, call] of calls.entries()) {
      const declaration = declarations[index];
      const name = declaration?.name;
      if (
        name == null ||
        !fileSystemDeclaration.test(declaration?.location?.file ?? "") ||
        descriptorOperations.test(name)
      ) {
        continue;
      }
      // A symlink target is relative to the link's directory. The link path itself is a regular fs operand.
      const positions = /^symlink(?:Sync)?$/u.test(name)
        ? [1]
        : twoPathOperations.test(name)
          ? [0, 1]
          : [0];
      let outside = false;
      for (const position of positions) {
        const argument = call.arguments?.[position];
        if (argument === undefined) {
          continue;
        }
        const [type] = await ctx.typeAt([argument]);
        if (
          typeof type?.literalValue === "number" ||
          type?.typeText === "number"
        ) {
          continue;
        }
        const resolved = await staticPath(ctx, argument);
        const filename = filePath(resolved?.value);
        if (filename === undefined) {
          ctx.recordGaps([
            {
              kind: "dynamic-filesystem-path",
              message:
                "The filesystem path could not be resolved within the package.",
              at: call.location,
            },
          ]);
          continue;
        }
        // An independent absolute path (for example /proc) does not imply a sibling package.
        if (
          path.posix.isAbsolute(filename) &&
          resolved?.moduleRelative !== true
        ) {
          continue;
        }
        const root = path.posix.join(workspaceBase, directory);
        const relative = path.posix.relative(
          root,
          path.posix.resolve(root, filename),
        );
        outside ||= relative === ".." || relative.startsWith("../");
      }
      if (outside) {
        ctx.report({
          at: call.location,
          message: "This filesystem operation resolves outside its package.",
        });
      }
    }
  },
});
