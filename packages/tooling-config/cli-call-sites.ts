import type {
  CallRef,
  DiagnosticLocation,
  RuleContext,
  SyntaxRef,
} from "@boringparts/verule";

type Site = { target: SyntaxRef; location: DiagnosticLocation };

async function propertyValues(
  ctx: RuleContext,
  value: SyntaxRef,
  names?: readonly string[],
  seen = new Set<string>(),
): Promise<SyntaxRef[]> {
  if (seen.has(value.handleId)) return [];
  const visited = new Set(seen).add(value.handleId);
  const [type] = await ctx.typeAt([value]);
  if (!type) return [];
  const [shape] = await ctx.projectTypes([type.ref], {
    select: { properties: true },
  });
  const fields = (shape?.properties ?? []).filter(
    (field) => field.declaration && (!names || names.includes(field.name)),
  );
  const members = await ctx.syntaxOf(
    fields.flatMap((field) => (field.declaration ? [field.declaration] : [])),
    { select: { kind: true, name: true, initializer: true } },
  );
  const values: SyntaxRef[] = [];
  for (const [index, member] of members.entries()) {
    const field = fields[index];
    const source =
      member.kind === "MethodDeclaration"
        ? member.syntax
        : (member.initializer ??
          (member.kind === "ShorthandPropertyAssignment" ? member.name : null));
    if (source) values.push(source);
    else if (field && member.kind === "PropertySignature") {
      // An annotation can hide the concrete initializer, including one supplied by object spread.
      const [instance] = await ctx.resolveInstances([value]);
      if (instance?.status !== "proved") continue;
      for (const { originSyntax } of instance.instances) {
        if (!originSyntax) continue;
        if (originSyntax.handleId !== value.handleId) {
          values.push(
            ...(await propertyValues(ctx, originSyntax, [field.name], visited)),
          );
          continue;
        }
        const [literal] = await ctx.syntaxOf([originSyntax], {
          select: { kind: true, location: true },
        });
        if (literal?.kind !== "ObjectLiteralExpression" || !literal.location)
          continue;
        const nodes = await ctx.findSyntax({ range: literal.location });
        const nested = nodes.filter(
          (node) =>
            node.kind === "ObjectLiteralExpression" &&
            node.ref.handleId !== originSyntax.handleId,
        );
        // Later spreads take precedence. Nested object literals describe other values.
        for (const spread of nodes
          .filter((node) => node.kind === "SpreadAssignment")
          .reverse()) {
          if (
            !spread.expression ||
            nested.some(
              (node) =>
                node.location.start <= spread.location.start &&
                node.location.end >= spread.location.end,
            )
          )
            continue;
          const resolved = await propertyValues(
            ctx,
            spread.expression,
            [field.name],
            visited,
          );
          if (resolved.length) {
            values.push(...resolved);
            break;
          }
        }
      }
    }
  }
  return values;
}

async function functionBody(
  ctx: RuleContext,
  target: SyntaxRef,
  seen = new Set<string>(),
): Promise<SyntaxRef | null> {
  if (seen.has(target.handleId)) return null;
  seen.add(target.handleId);
  const [node] = await ctx.syntaxOf([target], {
    select: { body: true, initializer: true, kind: true },
  });
  if (node?.body) return node.body;
  if (node?.initializer) return functionBody(ctx, node.initializer, seen);
  if (node?.kind === "PropertyAccessExpression") {
    const [value] = await ctx.resolveInstances([target]);
    if (value?.status === "proved" && value.instances.length === 1) {
      const origin = value.instances[0].originSyntax;
      if (origin && !seen.has(origin.handleId))
        return functionBody(ctx, origin, seen);
    }
  }
  const [binding] = await ctx.resolveDeclarations([target], {
    select: { syntax: true },
  });
  return binding?.syntax ? functionBody(ctx, binding.syntax, seen) : null;
}

/** Read the callback fields the CLI contract actually invokes, including fields introduced by object spread. */
async function contractCallbacks(
  ctx: RuleContext,
  name: string | null,
  definition: SyntaxRef,
) {
  if (name === "command") return propertyValues(ctx, definition, ["outputs"]);
  if (name === "atomic" || name === "stream")
    return propertyValues(ctx, definition, ["handler"]);
  if (name !== "text") return [];
  const presenters = await propertyValues(ctx, definition, [
    "success",
    "failures",
    "terminal",
    "records",
  ]);
  const callbacks: SyntaxRef[] = [];
  for (const presenter of presenters) {
    if (await functionBody(ctx, presenter)) callbacks.push(presenter);
    else callbacks.push(...(await propertyValues(ctx, presenter)));
  }
  return callbacks;
}

// The contract calls a registered handler with context supplied at runtime. Query the handler's own
// expressions directly and follow its resolved calls with their actual arguments.
async function callbackSites(
  ctx: RuleContext,
  body: SyntaxRef,
  accessedProperties?: ReadonlySet<string>,
) {
  const [scope] = await ctx.syntaxOf([body], { select: { location: true } });
  const calls: CallRef[] = [];
  const accesses: Site[] = [];
  if (!scope?.location) return { calls, accesses };
  const nodes = await ctx.findSyntax({
    range: scope.location,
    kinds: [
      "FunctionDeclaration",
      "ArrowFunction",
      "MethodDeclaration",
      "FunctionExpression",
      "CallExpression",
      "PropertyAccessExpression",
    ],
  });
  const nested = nodes.filter(
    (n) => n.kind !== "CallExpression" && n.kind !== "PropertyAccessExpression",
  );
  const direct = nodes.filter(
    (n) =>
      !nested.some(
        (f) =>
          f.location.start <= n.location.start &&
          f.location.end >= n.location.end,
      ),
  );
  for (const row of await ctx.resolveCalls(
    direct.filter((n) => n.kind === "CallExpression").map((n) => n.ref),
  )) {
    if (row.call) calls.push(row.call);
  }
  if (accessedProperties) {
    const members = direct.filter(
      (n) => n.kind === "PropertyAccessExpression" && n.name,
    );
    const names = await ctx.syntaxOf(
      members.flatMap((n) => (n.name ? [n.name] : [])),
      { select: { text: true } },
    );
    for (const [index, node] of members.entries()) {
      if (accessedProperties.has(names[index]?.text ?? ""))
        accesses.push({ target: node.ref, location: node.location });
    }
  }
  return { calls, accesses };
}

/** Finds calls reachable from exported runCli entries and, when requested, accesses to named properties. */
export async function reachableCliSites(
  ctx: RuleContext,
  accessedProperties?: ReadonlySet<string>,
) {
  const entries = await ctx.findSyntax({
    kinds: ["FunctionDeclaration", "VariableStatement", "ExportSpecifier"],
    textIncludes: ["runCli"],
  });
  const roots: SyntaxRef[] = [];
  for (const node of entries) {
    if (/^export\s+(?:async\s+)?function\s+runCli\s*[(<]/u.test(node.text)) {
      roots.push(node.ref);
    } else if (/^export\s+const\s+runCli\b/u.test(node.text)) {
      const declarations = await ctx.findSyntax({
        kinds: ["VariableDeclaration"],
        range: {
          file: node.location.file,
          start: node.location.start,
          end: node.location.end,
        },
        textIncludes: ["runCli"],
      });
      const initializer = declarations.find(({ text }) =>
        /^runCli\b/u.test(text),
      )?.initializer;
      if (initializer !== undefined) {
        roots.push(initializer);
      }
    }
  }
  const publicExports = entries.filter(
    ({ kind, text }) =>
      kind === "ExportSpecifier" && /(?:^|\bas\s+)runCli$/u.test(text.trim()),
  );
  for (const binding of await ctx.resolveDeclarations(
    publicExports.map(({ ref }) => ref),
    {
      select: { syntax: true },
    },
  )) {
    if (!binding.syntax) continue;
    const [target] = await ctx.syntaxOf([binding.syntax], {
      select: { kind: true, initializer: true },
    });
    roots.push(target?.initializer ?? binding.syntax);
  }
  if (roots.length === 0) {
    return [];
  }

  const effectOptions = {
    followCallbacks: true,
    includeReads: accessedProperties !== undefined,
    includeWrites: accessedProperties !== undefined,
  };
  const effects = await ctx.callEffects({ targets: roots, ...effectOptions });
  const calls = new Map<string, CallRef>();
  const sites: Site[] = [];
  function addEffects(results: typeof effects) {
    for (const result of results) {
      for (const call of result.calls) calls.set(call.handleId, call);
      for (const effect of result.effects) {
        if (accessedProperties?.has(effect.propertyName))
          sites.push({
            target: effect.targetSyntax,
            location: effect.location,
          });
      }
    }
  }
  addEffects(effects);
  const examined = new Set<string>();
  const bodies = new Set<string>();
  while (calls.size > examined.size) {
    const batch = [...calls.values()].filter((c) => !examined.has(c.handleId));
    const projected = await ctx.projectCalls(batch, {
      select: { callee: true, location: true, arguments: true },
    });
    const selected = projected.flatMap((c) =>
      c.callee
        ? [{ target: c.callee, location: c.location, argument: c.arguments[0] }]
        : [],
    );
    const declarations = await ctx.resolveDeclarations(
      selected.map((s) => s.target),
      { select: { name: true, location: true } },
    );
    for (const call of batch) examined.add(call.handleId);
    for (const [index, site] of selected.entries()) {
      sites.push(site);
      const binding = declarations[index];
      if (
        !site.argument ||
        !binding?.location?.file.includes("/@boringparts/cli-contract/dist/")
      )
        continue;
      for (const target of await contractCallbacks(
        ctx,
        binding.name,
        site.argument,
      )) {
        const body = await functionBody(ctx, target);
        if (!body || bodies.has(body.handleId)) continue;
        bodies.add(body.handleId);
        const direct = await callbackSites(ctx, body, accessedProperties);
        sites.push(...direct.accesses);
        for (const call of direct.calls) calls.set(call.handleId, call);
        const resolved = await ctx.calleesOf(direct.calls);
        const follow = resolved
          .filter((result) => result.resolvedTargets.length > 0)
          .map((result) => result.call);
        if (follow.length)
          addEffects(
            await ctx.callEffects({ targets: follow, ...effectOptions }),
          );
      }
    }
  }
  const declarations = await ctx.resolveDeclarations(
    sites.map((s) => s.target),
    { select: { name: true, location: true } },
  );
  return sites.map((site, index) => ({
    ...site,
    declaration: declarations[index],
  }));
}
