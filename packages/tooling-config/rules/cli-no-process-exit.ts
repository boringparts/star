import {
  defineRule,
  type DiagnosticLocation,
  type RuleContext,
} from "@boringparts/verule";

import { reachableCliSites } from "../cli-call-sites.ts";

function isProcessExit(
  declaration:
    | { name: string | null; location: DiagnosticLocation | null }
    | undefined,
) {
  return (
    declaration?.name === "exit" &&
    /(?:^|\/)@types\/node\/process\.d\.ts$/u.test(
      declaration.location?.file ?? "",
    )
  );
}

async function processExitSources(ctx: RuleContext) {
  const nodes = await ctx.findSyntax({
    kinds: ["Identifier", "PropertyAccessExpression"],
    textIncludes: ["exit"],
  });
  const declarations = await ctx.resolveDeclarations(
    nodes.map(({ ref }) => ref),
    { select: { name: true, location: true } },
  );
  return nodes
    .filter((_, index) => isProcessExit(declarations[index]))
    .map(({ ref }) => ref);
}

export const cliNoProcessExit = defineRule({
  id: "cli-no-process-exit",
  description: "Return an exit code from command execution.",
  async run(ctx) {
    const sites = await reachableCliSites(ctx);
    if (sites.length === 0) return;
    const sources = await processExitSources(ctx);
    const possibleAliases = sites.filter(
      ({ declaration }) => !isProcessExit(declaration),
    );
    const flow =
      sources.length && possibleAliases.length
        ? await ctx.valuePropagation({
            from: sources,
            to: possibleAliases.map(({ target }) => target),
          })
        : undefined;
    const aliases = new Set(
      flow?.reachableTargets.map(({ handleId }) => handleId),
    );
    for (const { declaration, location, target } of sites) {
      if (!isProcessExit(declaration) && !aliases.has(target.handleId))
        continue;
      ctx.report({
        at: location,
        message:
          "Return an exit code from the command and let the CLI entry point set process.exitCode.",
      });
    }
  },
});
