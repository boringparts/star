/**
 * Splits multi-line text safely for `@boringparts/cli-contract`'s `text.lines(...)`,
 * stripping NUL bytes and guaranteeing a non-empty tuple with at least one non-empty line.
 */
export function toSafeTextLines(
  raw: string | undefined,
  fallback: string,
): readonly [string, ...string[]] {
  if (raw === undefined) {
    return [fallback];
  }
  const cleaned = raw.replaceAll("\0", "");
  const parts = cleaned.split(/\r?\n/u);
  const first = parts[0];
  if (first === undefined || !parts.some((line) => line.trim().length > 0)) {
    return [fallback];
  }
  return [first, ...parts.slice(1)];
}

/**
 * Sanitizes arbitrary text into a single line safe for `text.line(...)`.
 */
export function toSingleSafeLine(
  raw: string | undefined,
  fallback: string,
): string {
  if (raw === undefined) {
    return fallback;
  }
  const single = raw.replaceAll("\0", "").replaceAll(/\r?\n/gu, " ").trim();
  return single.length > 0 ? single : fallback;
}
