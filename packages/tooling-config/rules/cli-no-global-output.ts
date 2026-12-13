import {
  defineRule,
  type DiagnosticLocation,
  type RuleContext,
  type SyntaxRef,
} from "@boringparts/verule";

import { reachableCliSites } from "../cli-call-sites.ts";

const processDeclaration = /(?:^|\/)@types\/node\/process\.d\.ts$/u;
const consoleDeclaration = /(?:^|\/)@types\/node\/console\.d\.ts$/u;
const processOperations = new Set(["stdout", "stderr"]);
const consoleOperations = new Set([
  "assert",
  "clear",
  "count",
  "countReset",
  "debug",
  "dir",
  "dirxml",
  "error",
  "group",
  "groupCollapsed",
  "groupEnd",
  "info",
  "log",
  "profile",
  "profileEnd",
  "table",
  "time",
  "timeEnd",
  "timeLog",
  "timeStamp",
  "trace",
  "warn",
]);

const outputProperties = new Set([...processOperations, ...consoleOperations]);

function isGlobalOutput(
  name: string | null,
  declaration: DiagnosticLocation | null | undefined,
): boolean {
  const file = declaration?.file ?? "";
  return (
    (name !== null &&
      consoleOperations.has(name) &&
      consoleDeclaration.test(file)) ||
    (name !== null &&
      processOperations.has(name) &&
      processDeclaration.test(file))
  );
}

function isGlobalConsole(
  declaration:
    | { name: string | null; location: DiagnosticLocation | null }
    | undefined,
) {
  return (
    declaration?.name === "console" &&
    /(?:^|\/)@types\/node\/(?:web-globals\/console|console|globals)\.d\.ts$/u.test(
      declaration.location?.file ?? "",
    )
  );
}

async function globalConsoleSources(ctx: RuleContext) {
  const nodes = await ctx.findSyntax({
    kinds: ["Identifier", "PropertyAccessExpression"],
    textIncludes: ["console"],
  });
  const declarations = await ctx.resolveDeclarations(
    nodes.map(({ ref }) => ref),
    { select: { name: true, location: true } },
  );
  return nodes
    .filter((_, index) => isGlobalConsole(declarations[index]))
    .map(({ ref }) => ref);
}

export const cliNoGlobalOutput = defineRule({
  id: "cli-no-global-output",
  description:
    "Route command output through the injected CLI output interface.",
  async run(ctx) {
    const sites = await reachableCliSites(ctx, outputProperties);
    const outputSites = [];
    let consoleSources: Promise<readonly SyntaxRef[]> | undefined;
    for (const site of sites) {
      const { declaration } = site;
      if (
        !declaration ||
        !isGlobalOutput(declaration.name, declaration.location)
      )
        continue;
      if (consoleDeclaration.test(declaration.location?.file ?? "")) {
        const [member] = await ctx.syntaxOf([site.target], {
          select: { expression: true },
        });
        if (member?.expression) {
          const [receiver] = await ctx.resolveDeclarations(
            [member.expression],
            { select: { name: true, location: true } },
          );
          if (!isGlobalConsole(receiver)) {
            consoleSources ??= globalConsoleSources(ctx);
            const from = await consoleSources;
            if (from.length === 0) continue;
            const propagation = await ctx.valuePropagation({
              from,
              to: member.expression,
            });
            if (!propagation.results.some(({ status }) => status === "proved"))
              continue;
          }
        }
      }
      outputSites.push(site);
    }
    const reported = new Set<string>();
    for (const { location } of outputSites) {
      const key = `${location.file}:${location.start}`;
      if (!reported.has(key)) {
        reported.add(key);
        ctx.report({
          at: location,
          message:
            "Use the injected CLI output instead of the global console or process streams.",
        });
      }
    }
  },
});
