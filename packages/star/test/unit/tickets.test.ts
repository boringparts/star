import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createTicketsClient,
  isStarTicketsError,
} from "../../src/tickets/index.ts";

function withTempDir(fn: (dir: string) => Promise<void> | void): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "star-tickets-unit-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

void describe("local ticket graph SDK", () => {
  void it("initializes graphs with distinct stable IDs and minimal project files", async () => {
    await withTempDir(async (root) => {
      const firstDir = path.join(root, "graph-a");
      const secondDir = path.join(root, "graph-b");
      const firstClient = createTicketsClient({ cwd: firstDir });
      const secondClient = createTicketsClient({ cwd: secondDir });

      const first = await firstClient.initGraph({
        ticketsDir: "./specs/issues/",
        completedStatuses: ["done", "resolved"],
      });
      const second = await secondClient.initGraph({
        configPath: "custom-tickets.json",
        ticketsDir: "work",
        completedStatuses: ["closed"],
      });

      assert.equal(first.configPath, path.join(firstDir, "star-tickets.json"));
      assert.equal(first.ticketsDir, "specs/issues");
      assert.deepStrictEqual(first.completedStatuses, ["done", "resolved"]);
      assert.match(first.ticketGraphId, /^tg_[0-9a-f]{24}$/u);

      assert.equal(
        second.configPath,
        path.join(secondDir, "custom-tickets.json"),
      );
      assert.equal(second.ticketsDir, "work");
      assert.deepStrictEqual(second.completedStatuses, ["closed"]);
      assert.match(second.ticketGraphId, /^tg_[0-9a-f]{24}$/u);
      assert.notEqual(first.ticketGraphId, second.ticketGraphId);

      assert.deepStrictEqual(readdirSync(firstDir).toSorted(), [
        "specs",
        "star-tickets.json",
      ]);
      assert.equal(existsSync(path.join(firstDir, "specs/issues")), true);
      assert.deepStrictEqual(
        JSON.parse(readFileSync(first.configPath, "utf8")),
        {
          format: "star-ticket-graph",
          schemaVersion: 1,
          ticketGraphId: first.ticketGraphId,
          ticketsDir: "specs/issues",
          completedStatuses: ["done", "resolved"],
        },
      );
    });
  });

  void it("creates tickets with explicit or auto-assigned IDs, distinguishes 01 from 1, and rejects duplicate IDs without modifying originals", async () => {
    await withTempDir(async (root) => {
      const client = createTicketsClient({ cwd: root });
      const graph = await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      const zeroOne = await client.createTicket({
        id: "01",
        status: "open",
        blockedBy: [],
        body: "# First Padded\n\nBody for 01.\n",
      });
      const one = await client.createTicket({
        id: "1",
        status: "resolved",
        blockedBy: ["01"],
        body: "# Unpadded One\n\nBody for 1.\n",
      });
      const autoNext = await client.createTicket({
        status: "open",
        body: "# Auto Two\n\nAssigned automatically.\n",
      });

      assert.equal(zeroOne.ticket.id, "01");
      assert.equal(zeroOne.ticket.completed, false);
      assert.equal(zeroOne.ticket.title, "First Padded");
      assert.equal(one.ticket.id, "1");
      assert.equal(one.ticket.completed, true);
      assert.deepStrictEqual(one.ticket.blockedBy, ["01"]);
      assert.equal(autoNext.ticket.id, "02");

      const originalContent = readFileSync(zeroOne.ticket.filePath, "utf8");
      await assert.rejects(
        () =>
          client.createTicket({
            id: "01",
            status: "resolved",
            filename: "dup-01.md",
            body: "# Replacement\n",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "state_conflict" &&
          error.code === "TICKET_ID_ALREADY_EXISTS",
      );
      assert.equal(
        readFileSync(zeroOne.ticket.filePath, "utf8"),
        originalContent,
      );
      assert.equal(existsSync(path.join(root, "issues/dup-01.md")), false);

      const shownZeroOne = await client.showTicket({ ticketId: "01" });
      const shownOne = await client.showTicket({ ticketId: "1" });
      assert.equal(shownZeroOne.ticketGraphId, graph.ticketGraphId);
      assert.equal(
        shownZeroOne.ticket.body,
        "# First Padded\n\nBody for 01.\n",
      );
      assert.equal(shownOne.ticket.body, "# Unpadded One\n\nBody for 1.\n");

      const listed = await client.listTickets();
      assert.equal(listed.ticketGraphId, graph.ticketGraphId);
      assert.deepStrictEqual(listed.completedStatuses, ["resolved"]);
      assert.deepStrictEqual(
        listed.items.map((item) => ({
          id: item.id,
          status: item.status,
          completed: item.completed,
          blockedBy: item.blockedBy,
        })),
        [
          { id: "01", status: "open", completed: false, blockedBy: [] },
          { id: "02", status: "open", completed: false, blockedBy: [] },
          { id: "1", status: "resolved", completed: true, blockedBy: ["01"] },
        ],
      );
    });
  });

  void it("finds tickets after body edits, title changes, and subdirectory moves without rewriting files, preserving verbatim references", async () => {
    await withTempDir(async (root) => {
      const client = createTicketsClient({ cwd: root });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });

      const missingTarget = path.join(root, "does-not-exist", "notes.md");
      const rawBody = [
        "# Original Title",
        "",
        `Ref file: ${missingTarget}`,
        "Ref URL: https://127.0.0.1:1/unreachable/spec#section-2",
        "Ref commit: deadbeefcafebabe0123456789abcdef01234567",
        "",
      ].join("\n");
      const created = await client.createTicket({
        id: "07",
        status: "open",
        body: rawBody,
      });

      // Add a plain non-frontmatter note in ticketsDir; queries must ignore it cleanly.
      writeFileSync(
        path.join(root, "issues", "README.md"),
        "# Ticket Folder Notes\n\nPlain Markdown without frontmatter.\n",
        "utf8",
      );

      // Edit heading/body, keep CRLF, add unknown frontmatter key, unquoted leading-zero id, and block sequence blocked_by.
      const nestedDir = path.join(root, "issues", "nested", "area");
      mkdirSync(nestedDir, { recursive: true });
      const movedPath = path.join(nestedDir, "renamed-work.md");
      renameSync(created.ticket.filePath, movedPath);
      const editedContent = [
        "---",
        "id: 07",
        "status: open",
        "owner: external-editor",
        "blocked_by:",
        "  - '01'",
        "  - 02",
        "---",
        "",
        "# Renamed Title",
        "",
        `Still points to ${missingTarget}`,
        "URL stays verbatim: http://invalid.example.test/item?a=1#b",
        "Commit stays verbatim: 0123456789abcdef0123456789abcdef01234567",
        "",
      ].join("\r\n");
      writeFileSync(movedPath, editedContent, "utf8");
      const mtimeBefore = statSync(movedPath).mtimeMs;

      const shown = await client.showTicket({ ticketId: "07" });
      const listed = await client.listTickets();

      assert.equal(shown.ticket.id, "07");
      assert.equal(shown.ticket.title, "Renamed Title");
      assert.equal(shown.ticket.filePath, movedPath);
      assert.deepStrictEqual(shown.ticket.blockedBy, ["01", "02"]);
      assert.equal(
        shown.ticket.body,
        [
          "# Renamed Title",
          "",
          `Still points to ${missingTarget}`,
          "URL stays verbatim: http://invalid.example.test/item?a=1#b",
          "Commit stays verbatim: 0123456789abcdef0123456789abcdef01234567",
          "",
        ].join("\r\n"),
      );
      assert.equal(listed.items.length, 1);
      assert.equal(listed.items[0]?.filePath, movedPath);
      assert.equal(readFileSync(movedPath, "utf8"), editedContent);
      assert.equal(statSync(movedPath).mtimeMs, mtimeBefore);
      assert.equal(existsSync(missingTarget), false);
      assert.deepStrictEqual(readdirSync(root).toSorted(), [
        "issues",
        "star-tickets.json",
      ]);
    });
  });

  void it("rejects legacy Tickets 2.0 configs and ticket files without modifying originals", async () => {
    await withTempDir(async (root) => {
      const schemaDir = path.join(root, "legacy-schema");
      mkdirSync(schemaDir, { recursive: true });
      const schemaConfigPath = path.join(schemaDir, "ticket-graph.json");
      const schemaConfigContent = JSON.stringify(
        {
          $schema: "https://example.com/@ykdz/tickets/ticket-graph.schema.json",
          tickets: "issues",
          completion: { values: ["done"] },
        },
        null,
        2,
      );
      writeFileSync(schemaConfigPath, schemaConfigContent, "utf8");
      const schemaClient = createTicketsClient({ cwd: schemaDir });
      await assert.rejects(
        () => schemaClient.listTickets({ configPath: "ticket-graph.json" }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "unsupported_format" &&
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
      );
      await assert.rejects(
        () =>
          schemaClient.initGraph({
            configPath: "ticket-graph.json",
            ticketsDir: "issues",
            completedStatuses: ["done"],
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "unsupported_format" &&
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
      );
      assert.equal(readFileSync(schemaConfigPath, "utf8"), schemaConfigContent);

      const historySiblingDir = path.join(root, "legacy-history");
      mkdirSync(historySiblingDir, { recursive: true });
      const historyConfigPath = path.join(historySiblingDir, "custom.json");
      const historyLogPath = `${historyConfigPath}.history.jsonl`;
      writeFileSync(historyConfigPath, '{"tickets":"issues"}\n', "utf8");
      writeFileSync(historyLogPath, '{"event":"created"}\n', "utf8");
      const historyClient = createTicketsClient({ cwd: historySiblingDir });
      await assert.rejects(
        () => historyClient.listTickets({ configPath: "custom.json" }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
      );
      assert.equal(
        readFileSync(historyLogPath, "utf8"),
        '{"event":"created"}\n',
      );

      // Legacy ticket file without `id` inside an existing ticketsDir must be rejected even on initGraph.
      const legacyTicketDir = path.join(root, "legacy-ticket");
      mkdirSync(path.join(legacyTicketDir, "issues"), { recursive: true });
      const legacyTicketPath = path.join(legacyTicketDir, "issues", "01.md");
      const legacyTicketContent =
        "---\nstatus: open\nblocked_by: []\n---\n\n# Old Ticket\n";
      writeFileSync(legacyTicketPath, legacyTicketContent, "utf8");
      const legacyTicketClient = createTicketsClient({ cwd: legacyTicketDir });
      await assert.rejects(
        () =>
          legacyTicketClient.initGraph({
            ticketsDir: "issues",
            completedStatuses: ["resolved"],
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "unsupported_format" &&
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
      );
      assert.equal(
        existsSync(path.join(legacyTicketDir, "star-tickets.json")),
        false,
      );
      assert.equal(readFileSync(legacyTicketPath, "utf8"), legacyTicketContent);
    });
  });

  void it("fails loudly on malformed config, malformed frontmatter, missing tickets, and duplicate IDs", async () => {
    await withTempDir(async (root) => {
      const client = createTicketsClient({ cwd: root });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      await assert.rejects(
        () => client.showTicket({ ticketId: "99" }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "not_found" &&
          error.code === "TICKET_NOT_FOUND",
      );

      writeFileSync(
        path.join(root, "issues", "bad-a.md"),
        '---\nid: "05"\nstatus: "open"\n---\n# A\n',
        "utf8",
      );
      writeFileSync(
        path.join(root, "issues", "bad-b.md"),
        '---\nid: "05"\nstatus: "open"\n---\n# B\n',
        "utf8",
      );
      await assert.rejects(
        () => client.listTickets(),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "state_conflict" &&
          error.code === "DUPLICATE_TICKET_ID",
      );

      // Clean up duplicates, then drop a legacy file into an initialized graph and confirm queries fail loudly without altering it.
      rmSync(path.join(root, "issues", "bad-a.md"));
      rmSync(path.join(root, "issues", "bad-b.md"));
      const droppedLegacyPath = path.join(root, "issues", "legacy.md");
      const droppedLegacyContent = "---\nstatus: open\n---\n# Legacy\n";
      writeFileSync(droppedLegacyPath, droppedLegacyContent, "utf8");
      await assert.rejects(
        () => client.listTickets(),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "unsupported_format" &&
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
      );
      assert.equal(
        readFileSync(droppedLegacyPath, "utf8"),
        droppedLegacyContent,
      );
      rmSync(droppedLegacyPath);

      // Reject escaping paths and invalid inputs before touching disk.
      await assert.rejects(
        () =>
          client.initGraph({
            configPath: "other.json",
            ticketsDir: "../outside",
            completedStatuses: ["done"],
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_ARGUMENT",
      );
      await assert.rejects(
        () =>
          client.createTicket({
            status: "open",
            filename: "../escape.md",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_ARGUMENT",
      );
      await assert.rejects(
        () =>
          client.createTicket({
            status: "open",
            blockedBy: ["01", "01"],
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_ARGUMENT",
      );
      assert.equal(existsSync(path.join(root, "other.json")), false);
    });
  });
});
