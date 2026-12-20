import {
  ticketBlockedBySchema,
  ticketIdSchema,
  ticketStatusSchema,
} from "@star/protocol";

import { StarTicketsError } from "./errors.ts";

export type ParsedTicketMarkdown = {
  readonly id: string;
  readonly status: string;
  readonly blockedBy: readonly string[];
  readonly body: string;
  readonly title?: string;
};

type ParsedScalar =
  | { readonly ok: true; readonly value: string }
  | { readonly ok: false; readonly reason: string };

function createTicketFileInvalid(
  filePath: string,
  detail: string,
): StarTicketsError {
  return new StarTicketsError({
    category: "invalid_argument",
    code: "TICKET_FILE_INVALID",
    message: `Invalid ticket Markdown file '${filePath}': ${detail}`,
    details: { filePath },
  });
}

function createLegacyTicketFileError(filePath: string): StarTicketsError {
  return new StarTicketsError({
    category: "unsupported_format",
    code: "UNSUPPORTED_LEGACY_TICKET_FORMAT",
    message: `Unsupported legacy ticket format at '${filePath}': frontmatter contains 'status' or 'blocked_by' without a required string 'id' field. Star does not modify, backfill, or adopt legacy Tickets 2.0 files.`,
    details: { filePath },
  });
}

function stripTrailingYamlComment(raw: string): string {
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (raw[i + 1] === "'") {
          i += 1;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || raw[i - 1] === " " || raw[i - 1] === "\t")) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function parseYamlScalar(raw: string): ParsedScalar {
  const trimmed = raw.trimStart();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Expected a non-empty scalar value." };
  }
  if (trimmed.startsWith('"')) {
    let escaped = false;
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        const rest = stripTrailingYamlComment(trimmed.slice(i + 1)).trim();
        if (rest.length > 0) {
          return {
            ok: false,
            reason: "Unexpected trailing text after double-quoted string.",
          };
        }
        try {
          const parsed: unknown = JSON.parse(trimmed.slice(0, i + 1));
          if (typeof parsed !== "string") {
            return { ok: false, reason: "Expected a string scalar." };
          }
          return { ok: true, value: parsed };
        } catch {
          return { ok: false, reason: "Invalid double-quoted string escape." };
        }
      }
    }
    return { ok: false, reason: "Unterminated double-quoted string." };
  }
  if (trimmed.startsWith("'")) {
    let value = "";
    for (let i = 1; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === "'") {
        if (trimmed[i + 1] === "'") {
          value += "'";
          i += 1;
          continue;
        }
        const rest = stripTrailingYamlComment(trimmed.slice(i + 1)).trim();
        if (rest.length > 0) {
          return {
            ok: false,
            reason: "Unexpected trailing text after single-quoted string.",
          };
        }
        return { ok: true, value };
      }
      value += ch;
    }
    return { ok: false, reason: "Unterminated single-quoted string." };
  }
  const value = stripTrailingYamlComment(trimmed);
  if (value.length === 0) {
    return { ok: false, reason: "Expected a non-empty scalar value." };
  }
  return { ok: true, value };
}

function parseInlineYamlStringArray(
  raw: string,
):
  | { readonly ok: true; readonly values: string[] }
  | { readonly ok: false; readonly reason: string } {
  const withoutComment = stripTrailingYamlComment(raw.trimStart());
  if (!withoutComment.startsWith("[") || !withoutComment.endsWith("]")) {
    return {
      ok: false,
      reason: 'Expected a YAML array sequence (e.g. [] or ["01"]).',
    };
  }
  const inner = withoutComment.slice(1, -1).trim();
  if (inner.length === 0) {
    return { ok: true, values: [] };
  }
  const tokens: string[] = [];
  let start = 0;
  let quote: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        if (inner[i + 1] === "'") {
          i += 1;
        } else {
          quote = undefined;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ",") {
      tokens.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (quote !== undefined) {
    return { ok: false, reason: "Unterminated quoted string in array." };
  }
  tokens.push(inner.slice(start));

  const values: string[] = [];
  for (const token of tokens) {
    const parsed = parseYamlScalar(token);
    if (!parsed.ok) {
      return { ok: false, reason: parsed.reason };
    }
    values.push(parsed.value);
  }
  return { ok: true, values };
}

function splitFrontmatter(
  content: string,
  filePath: string,
): { readonly frontmatter: string; readonly body: string } | undefined {
  const openMatch = /^---(\r?\n)/u.exec(content);
  if (openMatch === null) {
    return undefined;
  }
  const afterOpen = openMatch[0].length;
  const closeRegex = /(?:^|\r?\n)---(\r?\n|$)/gu;
  closeRegex.lastIndex = afterOpen;
  const closeMatch = closeRegex.exec(content);
  if (closeMatch === null) {
    throw createTicketFileInvalid(
      filePath,
      "unterminated YAML frontmatter block.",
    );
  }
  const frontmatter = content.slice(afterOpen, closeMatch.index);
  let body = content.slice(closeMatch.index + closeMatch[0].length);
  // Strip a single optional blank separator line after the closing delimiter so serialization round-trips verbatim.
  if (body.startsWith("\r\n")) {
    body = body.slice(2);
  } else if (body.startsWith("\n")) {
    body = body.slice(1);
  }
  return { frontmatter, body };
}

function extractLeadingTitle(body: string): string | undefined {
  for (const line of body.split(/\r?\n/u)) {
    if (line.trim().length === 0) {
      continue;
    }
    const match = /^#\s+(.+?)\s*$/u.exec(line);
    return match !== null ? match[1] : undefined;
  }
  return undefined;
}

/**
 * Parses a Star ticket Markdown file. Returns `undefined` when the file has no
 * leading YAML frontmatter block (so plain notes like `README.md` are skipped).
 * Throws `UNSUPPORTED_LEGACY_TICKET_FORMAT` for Tickets 2.0 files lacking `id`.
 */
export function parseTicketMarkdown(
  content: string,
  filePath: string,
): ParsedTicketMarkdown | undefined {
  const split = splitFrontmatter(content, filePath);
  if (split === undefined) {
    return undefined;
  }

  const lines = split.frontmatter.split(/\r?\n/u);
  let hasId = false;
  let hasStatus = false;
  let hasBlockedBy = false;
  let rawIdValue: string | undefined;
  let rawStatusValue: string | undefined;
  let blockedByValues: string[] | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) {
      continue;
    }
    // Skip indented continuation lines of unknown top-level keys.
    if (line.startsWith(" ") || line.startsWith("\t")) {
      continue;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(.*)$/u.exec(line);
    if (match === null) {
      throw createTicketFileInvalid(
        filePath,
        `malformed frontmatter line '${line}'.`,
      );
    }
    const key = match[1]!;
    const rawValue = match[2]!;

    if (key === "id") {
      if (hasId) {
        throw createTicketFileInvalid(
          filePath,
          "duplicate 'id' key in frontmatter.",
        );
      }
      hasId = true;
      rawIdValue = rawValue;
      continue;
    }

    if (key === "status") {
      if (hasStatus) {
        throw createTicketFileInvalid(
          filePath,
          "duplicate 'status' key in frontmatter.",
        );
      }
      hasStatus = true;
      rawStatusValue = rawValue;
      continue;
    }

    if (key === "blocked_by") {
      if (hasBlockedBy) {
        throw createTicketFileInvalid(
          filePath,
          "duplicate 'blocked_by' key in frontmatter.",
        );
      }
      hasBlockedBy = true;
      const trimmedValue = stripTrailingYamlComment(rawValue).trim();
      if (trimmedValue.length > 0) {
        const inline = parseInlineYamlStringArray(rawValue);
        if (!inline.ok) {
          throw createTicketFileInvalid(
            filePath,
            `invalid 'blocked_by' field: ${inline.reason}`,
          );
        }
        blockedByValues = inline.values;
      } else {
        const items: string[] = [];
        let j = i + 1;
        while (j < lines.length) {
          const next = lines[j]!;
          if (next.trim().length === 0 || next.trimStart().startsWith("#")) {
            j += 1;
            continue;
          }
          const itemMatch = /^[ \t]+-[ \t]+(.*)$/u.exec(next);
          if (itemMatch === null) {
            break;
          }
          const itemScalar = parseYamlScalar(itemMatch[1]!);
          if (!itemScalar.ok) {
            throw createTicketFileInvalid(
              filePath,
              `invalid 'blocked_by' list item: ${itemScalar.reason}`,
            );
          }
          items.push(itemScalar.value);
          j += 1;
        }
        if (items.length === 0) {
          throw createTicketFileInvalid(
            filePath,
            "invalid 'blocked_by' field: expected '[]' or a block sequence.",
          );
        }
        blockedByValues = items;
        i = j - 1;
      }
    }
  }

  // Legacy Tickets 2.0 files omit `id` while declaring `status` or `blocked_by`.
  if (!hasId && (hasStatus || hasBlockedBy)) {
    throw createLegacyTicketFileError(filePath);
  }
  if (!hasId || rawIdValue === undefined) {
    throw createTicketFileInvalid(filePath, "missing required 'id' field.");
  }
  const parsedId = parseYamlScalar(rawIdValue);
  if (!parsedId.ok) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'id' field: ${parsedId.reason}`,
    );
  }
  const idCheck = ticketIdSchema.safeParse(parsedId.value);
  if (!idCheck.success) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'id' value '${parsedId.value}': ${idCheck.error.issues[0]?.message ?? "invalid ID."}`,
    );
  }

  if (!hasStatus || rawStatusValue === undefined) {
    throw createTicketFileInvalid(filePath, "missing required 'status' field.");
  }
  const parsedStatus = parseYamlScalar(rawStatusValue);
  if (!parsedStatus.ok) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'status' field: ${parsedStatus.reason}`,
    );
  }
  const statusCheck = ticketStatusSchema.safeParse(parsedStatus.value);
  if (!statusCheck.success) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'status' value: ${statusCheck.error.issues[0]?.message ?? "invalid status."}`,
    );
  }

  const blockedCheck = ticketBlockedBySchema.safeParse(blockedByValues ?? []);
  if (!blockedCheck.success) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'blocked_by' value: ${blockedCheck.error.issues[0]?.message ?? "invalid blocked_by."}`,
    );
  }

  const title = extractLeadingTitle(split.body);
  return {
    id: idCheck.data,
    status: statusCheck.data,
    blockedBy: blockedCheck.data,
    body: split.body,
    ...(title !== undefined ? { title } : {}),
  };
}

/**
 * Serializes a new Star ticket Markdown file with explicit double-quoted
 * string `id` and `status` fields, preserving leading zeros and exact body text.
 */
export function serializeTicketMarkdown(ticket: {
  readonly id: string;
  readonly status: string;
  readonly blockedBy: readonly string[];
  readonly body: string;
}): string {
  const header = [
    "---",
    `id: ${JSON.stringify(ticket.id)}`,
    `status: ${JSON.stringify(ticket.status)}`,
    `blocked_by: [${ticket.blockedBy.map((dep) => JSON.stringify(dep)).join(", ")}]`,
    "---",
  ].join("\n");
  return ticket.body.length === 0
    ? `${header}\n`
    : `${header}\n\n${ticket.body}`;
}
