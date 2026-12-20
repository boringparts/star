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
  options?: { readonly field?: string; readonly ticketId?: string },
): StarTicketsError {
  return new StarTicketsError({
    category: "invalid_argument",
    code: "TICKET_FILE_INVALID",
    message: `Invalid ticket Markdown file '${filePath}': ${detail}`,
    details: {
      filePath,
      ...(options?.field !== undefined ? { field: options.field } : {}),
      ...(options?.ticketId !== undefined
        ? { ticketId: options.ticketId }
        : {}),
    },
  });
}

function createLegacyTicketFileError(filePath: string): StarTicketsError {
  return new StarTicketsError({
    category: "unsupported_format",
    code: "UNSUPPORTED_LEGACY_TICKET_FORMAT",
    message: `Unsupported legacy ticket format at '${filePath}': frontmatter contains 'status' or 'blocked_by' without a required string 'id' field. Star does not modify, backfill, or adopt legacy Tickets 2.0 files.`,
    details: { filePath, field: "id" },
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
  if (value.startsWith("[") || value.startsWith("{")) {
    return {
      ok: false,
      reason: "Expected a string scalar, not a YAML collection.",
    };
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
  const emptyCloseMatch = /^---(\r?\n|$)/u.exec(content.slice(afterOpen));
  if (emptyCloseMatch !== null) {
    let body = content.slice(afterOpen + emptyCloseMatch[0].length);
    if (body.startsWith("\r\n")) {
      body = body.slice(2);
    } else if (body.startsWith("\n")) {
      body = body.slice(1);
    }
    return { frontmatter: "", body };
  }
  const closeRegex = /(?:^|\r?\n)---(\r?\n|$)/gu;
  closeRegex.lastIndex = afterOpen;
  const closeMatch = closeRegex.exec(content);
  if (closeMatch === null) {
    throw createTicketFileInvalid(
      filePath,
      "unterminated YAML frontmatter block.",
      { field: "frontmatter" },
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
  let pendingError:
    | { readonly detail: string; readonly field: string }
    | undefined;
  const recordPendingError = (detail: string, field: string): void => {
    if (pendingError === undefined) {
      pendingError = { detail, field };
    }
  };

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
      recordPendingError(
        `malformed frontmatter line '${line}'.`,
        "frontmatter",
      );
      continue;
    }
    const key = match[1]!;
    const rawValue = match[2]!;

    if (key === "id") {
      if (hasId) {
        throw createTicketFileInvalid(
          filePath,
          "duplicate 'id' key in frontmatter.",
          { field: "id" },
        );
      }
      hasId = true;
      rawIdValue = rawValue;
      continue;
    }

    if (key === "status") {
      if (hasStatus) {
        recordPendingError("duplicate 'status' key in frontmatter.", "status");
        continue;
      }
      hasStatus = true;
      rawStatusValue = rawValue;
      continue;
    }

    if (key === "blocked_by") {
      if (hasBlockedBy) {
        recordPendingError(
          "duplicate 'blocked_by' key in frontmatter.",
          "blocked_by",
        );
        continue;
      }
      hasBlockedBy = true;
      const trimmedValue = stripTrailingYamlComment(rawValue).trim();
      if (trimmedValue.length > 0) {
        const inline = parseInlineYamlStringArray(rawValue);
        if (!inline.ok) {
          recordPendingError(
            `invalid 'blocked_by' field: ${inline.reason}`,
            "blocked_by",
          );
          continue;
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
            if (next.startsWith(" ") || next.startsWith("\t")) {
              recordPendingError(
                `invalid 'blocked_by' list item line '${next}'.`,
                "blocked_by",
              );
              j += 1;
              continue;
            }
            break;
          }
          const itemScalar = parseYamlScalar(itemMatch[1]!);
          if (!itemScalar.ok) {
            recordPendingError(
              `invalid 'blocked_by' list item: ${itemScalar.reason}`,
              "blocked_by",
            );
            j += 1;
            continue;
          }
          items.push(itemScalar.value);
          j += 1;
        }
        if (items.length === 0) {
          recordPendingError(
            "invalid 'blocked_by' field: expected '[]' or a block sequence.",
            "blocked_by",
          );
        } else {
          blockedByValues = items;
        }
        i = j - 1;
      }
    }
  }

  // Legacy Tickets 2.0 files omit `id` while declaring `status` or `blocked_by`.
  if (!hasId && (hasStatus || hasBlockedBy)) {
    throw createLegacyTicketFileError(filePath);
  }
  if (!hasId || rawIdValue === undefined) {
    if (pendingError !== undefined) {
      throw createTicketFileInvalid(filePath, pendingError.detail, {
        field: pendingError.field,
      });
    }
    throw createTicketFileInvalid(filePath, "missing required 'id' field.", {
      field: "id",
    });
  }
  const parsedId = parseYamlScalar(rawIdValue);
  if (!parsedId.ok) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'id' field: ${parsedId.reason}`,
      { field: "id" },
    );
  }
  const idCheck = ticketIdSchema.safeParse(parsedId.value);
  if (!idCheck.success) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'id' value '${parsedId.value}': ${idCheck.error.issues[0]?.message ?? "invalid ID."}`,
      { field: "id" },
    );
  }
  const ticketId = idCheck.data;

  if (pendingError !== undefined) {
    throw createTicketFileInvalid(filePath, pendingError.detail, {
      field: pendingError.field,
      ticketId,
    });
  }

  if (!hasStatus || rawStatusValue === undefined) {
    throw createTicketFileInvalid(
      filePath,
      "missing required 'status' field.",
      { field: "status", ticketId },
    );
  }
  const parsedStatus = parseYamlScalar(rawStatusValue);
  if (!parsedStatus.ok) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'status' field: ${parsedStatus.reason}`,
      { field: "status", ticketId },
    );
  }
  const statusCheck = ticketStatusSchema.safeParse(parsedStatus.value);
  if (!statusCheck.success) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'status' value: ${statusCheck.error.issues[0]?.message ?? "invalid status."}`,
      { field: "status", ticketId },
    );
  }

  const blockedCheck = ticketBlockedBySchema.safeParse(blockedByValues ?? []);
  if (!blockedCheck.success) {
    throw createTicketFileInvalid(
      filePath,
      `invalid 'blocked_by' value: ${blockedCheck.error.issues[0]?.message ?? "invalid blocked_by."}`,
      { field: "blocked_by", ticketId },
    );
  }

  const title = extractLeadingTitle(split.body);
  return {
    id: ticketId,
    status: statusCheck.data,
    blockedBy: blockedCheck.data,
    body: split.body,
    ...(title !== undefined ? { title } : {}),
  };
}

type RawFrontmatterLine = {
  readonly text: string;
  readonly eol: string;
};

function splitFrontmatterRaw(
  content: string,
  filePath: string,
): {
  readonly prefix: string;
  readonly lines: RawFrontmatterLine[];
  readonly suffix: string;
} {
  const openMatch = /^---(\r?\n)/u.exec(content);
  if (openMatch === null) {
    throw createTicketFileInvalid(
      filePath,
      "missing required YAML frontmatter block.",
      { field: "frontmatter" },
    );
  }
  const afterOpen = openMatch[0].length;
  const closeRegex = /\r?\n---(?=\r?\n|$)/gu;
  closeRegex.lastIndex = afterOpen;
  const closeMatch = closeRegex.exec(content);
  if (closeMatch === null) {
    throw createTicketFileInvalid(
      filePath,
      "unterminated YAML frontmatter block.",
      { field: "frontmatter" },
    );
  }
  const eolBeforeClose = closeMatch[0].startsWith("\r\n") ? "\r\n" : "\n";
  const closeStart = closeMatch.index + eolBeforeClose.length;
  const rawFrontmatter = content.slice(afterOpen, closeStart);
  const lines: RawFrontmatterLine[] = [];
  const lineRegex = /([^\r\n]*)(\r\n|\n)/gu;
  for (const match of rawFrontmatter.matchAll(lineRegex)) {
    lines.push({ text: match[1]!, eol: match[2]! });
  }
  return {
    prefix: content.slice(0, afterOpen),
    lines,
    suffix: content.slice(closeStart),
  };
}

function extractTrailingYamlComment(raw: string): string {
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
      let start = i;
      while (start > 0 && (raw[start - 1] === " " || raw[start - 1] === "\t")) {
        start -= 1;
      }
      return raw.slice(start);
    }
  }
  return "";
}

/**
 * Rewrites only the top-level `status` value line inside a valid Star ticket
 * Markdown file, preserving all other frontmatter keys, inline comments, line
 * endings, and the entire body verbatim.
 */
export function replaceTicketStatusInMarkdown(
  content: string,
  filePath: string,
  newStatus: string,
): string {
  const parsed = parseTicketMarkdown(content, filePath);
  if (parsed === undefined) {
    throw createTicketFileInvalid(
      filePath,
      "missing required YAML frontmatter block.",
      { field: "frontmatter" },
    );
  }
  const raw = splitFrontmatterRaw(content, filePath);
  const statusIndex = raw.lines.findIndex((line) =>
    /^status:(.*)$/u.test(line.text),
  );
  if (statusIndex === -1) {
    throw createTicketFileInvalid(
      filePath,
      "missing required 'status' field.",
      { field: "status", ticketId: parsed.id },
    );
  }
  const line = raw.lines[statusIndex]!;
  const rawValue = /^status:(.*)$/u.exec(line.text)![1]!;
  const commentSuffix = extractTrailingYamlComment(rawValue);
  raw.lines[statusIndex] = {
    text: `status: ${JSON.stringify(newStatus)}${commentSuffix}`,
    eol: line.eol,
  };
  return (
    raw.prefix +
    raw.lines.map((entry) => entry.text + entry.eol).join("") +
    raw.suffix
  );
}

/**
 * Rewrites only the top-level `blocked_by` key interval (inline array or block
 * sequence) inside a valid Star ticket Markdown file, preserving all unrelated
 * frontmatter keys, inline comments, line endings, and body verbatim. If
 * `blocked_by` is omitted, inserts it immediately after the `status` line.
 */
export function replaceTicketBlockedByInMarkdown(
  content: string,
  filePath: string,
  newBlockedBy: readonly string[],
): string {
  const parsed = parseTicketMarkdown(content, filePath);
  if (parsed === undefined) {
    throw createTicketFileInvalid(
      filePath,
      "missing required YAML frontmatter block.",
      { field: "frontmatter" },
    );
  }
  const raw = splitFrontmatterRaw(content, filePath);
  const formatted = `[${newBlockedBy.map((dep) => JSON.stringify(dep)).join(", ")}]`;
  const blockedIndex = raw.lines.findIndex((line) =>
    /^blocked_by:(.*)$/u.test(line.text),
  );
  if (blockedIndex === -1) {
    const statusIndex = raw.lines.findIndex((line) =>
      /^status:(.*)$/u.test(line.text),
    );
    if (statusIndex === -1) {
      throw createTicketFileInvalid(
        filePath,
        "missing required 'status' field.",
        { field: "status", ticketId: parsed.id },
      );
    }
    raw.lines.splice(statusIndex + 1, 0, {
      text: `blocked_by: ${formatted}`,
      eol: raw.lines[statusIndex]!.eol,
    });
  } else {
    const headerLine = raw.lines[blockedIndex]!;
    const rawValue = /^blocked_by:(.*)$/u.exec(headerLine.text)![1]!;
    const commentSuffix = extractTrailingYamlComment(rawValue);
    const trimmedValue = stripTrailingYamlComment(rawValue).trim();
    if (trimmedValue.length > 0) {
      raw.lines[blockedIndex] = {
        text: `blocked_by: ${formatted}${commentSuffix}`,
        eol: headerLine.eol,
      };
    } else {
      let lastItemIndex = blockedIndex;
      for (let j = blockedIndex + 1; j < raw.lines.length; j += 1) {
        const nextText = raw.lines[j]!.text;
        if (
          nextText.trim().length === 0 ||
          nextText.trimStart().startsWith("#")
        ) {
          continue;
        }
        if (/^[ \t]+-[ \t]+(.*)$/u.test(nextText)) {
          lastItemIndex = j;
          continue;
        }
        break;
      }
      raw.lines.splice(blockedIndex, lastItemIndex - blockedIndex + 1, {
        text: `blocked_by: ${formatted}${commentSuffix}`,
        eol: raw.lines[lastItemIndex]!.eol,
      });
    }
  }
  return (
    raw.prefix +
    raw.lines.map((entry) => entry.text + entry.eol).join("") +
    raw.suffix
  );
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
