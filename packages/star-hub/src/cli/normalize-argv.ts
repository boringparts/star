/**
 * Normalizes `--json` flags appearing before `--` into `--output=json`
 * so `@boringparts/cli-contract` preserves `--output` conflict detection and
 * `--schema` discovery cleanly.
 */
export function normalizeCliArgv(argv: readonly string[]): readonly string[] {
  const result: string[] = [];
  let sawDoubleDash = false;
  for (const token of argv) {
    if (!sawDoubleDash && token === "--") {
      sawDoubleDash = true;
      result.push(token);
      continue;
    }
    if (!sawDoubleDash && token === "--json") {
      result.push("--output=json");
      continue;
    }
    result.push(token);
  }
  return result;
}
