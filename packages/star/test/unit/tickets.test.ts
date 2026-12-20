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

  void it("computes unfinished direct prerequisites only and filters unblocked/blocked among uncompleted tickets", async () => {
    await withTempDir(async (root) => {
      const client = createTicketsClient({ cwd: root });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done", "resolved"],
      });

      await client.createTicket({
        id: "A",
        status: "open",
        body: "# Ticket A\n",
      });
      await client.createTicket({
        id: "B",
        status: "open",
        blockedBy: ["A"],
        body: "# Ticket B\n",
      });
      await client.createTicket({
        id: "C",
        status: "in-progress",
        blockedBy: ["B"],
        body: "# Ticket C\n",
      });
      const ticketD = await client.createTicket({
        id: "D",
        status: "open",
        blockedBy: ["missing-id"],
        body: "# Ticket D\n",
      });
      assert.deepStrictEqual(ticketD.ticket.unfinishedDirectPrerequisites, [
        "missing-id",
      ]);

      const showCBefore = await client.showTicket({ ticketId: "C" });
      assert.equal(showCBefore.ticket.completed, false);
      assert.deepStrictEqual(showCBefore.ticket.blockedBy, ["B"]);
      assert.deepStrictEqual(showCBefore.ticket.unfinishedDirectPrerequisites, [
        "B",
      ]);

      const allBefore = await client.listTickets();
      assert.deepStrictEqual(
        allBefore.items.map((item) => ({
          id: item.id,
          unfinishedDirectPrerequisites: item.unfinishedDirectPrerequisites,
        })),
        [
          { id: "A", unfinishedDirectPrerequisites: [] },
          { id: "B", unfinishedDirectPrerequisites: ["A"] },
          { id: "C", unfinishedDirectPrerequisites: ["B"] },
          { id: "D", unfinishedDirectPrerequisites: ["missing-id"] },
        ],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ filter: "unblocked" })).items.map(
          (item) => item.id,
        ),
        ["A"],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ filter: "blocked" })).items.map(
          (item) => item.id,
        ),
        ["B", "C", "D"],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ status: "in-progress" })).items.map(
          (item) => item.id,
        ),
        ["C"],
      );

      // Mark B completed directly via disk edit (before status command slice): A is still open,
      // yet C has no unfinished direct prerequisites and B is excluded from unblocked/blocked filters.
      const bPath = path.join(root, "issues", "B.md");
      writeFileSync(
        bPath,
        readFileSync(bPath, "utf8").replace('status: "open"', 'status: "done"'),
        "utf8",
      );

      const showCAfter = await client.showTicket({ ticketId: "C" });
      assert.deepStrictEqual(showCAfter.ticket.blockedBy, ["B"]);
      assert.deepStrictEqual(
        showCAfter.ticket.unfinishedDirectPrerequisites,
        [],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ filter: "unblocked" })).items.map(
          (item) => item.id,
        ),
        ["A", "C"],
      );
      assert.deepStrictEqual(
        (
          await client.listTickets({
            filter: "unblocked",
            status: "in-progress",
          })
        ).items.map((item) => item.id),
        ["C"],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ filter: "blocked" })).items.map(
          (item) => item.id,
        ),
        ["D"],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ filter: "unblocked", status: "done" }))
          .items,
        [],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ status: "done" })).items.map(
          (item) => item.id,
        ),
        ["B"],
      );

      await assert.rejects(
        () =>
          client.listTickets({
            filter: "ready" as unknown as "unblocked",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_ARGUMENT",
      );
      await assert.rejects(
        () => client.listTickets({ status: "   " }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_ARGUMENT",
      );
    });
  });

  void it("checkGraph diagnoses invalid fields, duplicate IDs, missing refs, self-deps, cycles with cyclePath, and legacy files without rewriting anything", async () => {
    await withTempDir(async (root) => {
      const client = createTicketsClient({ cwd: root });
      const graph = await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      await client.createTicket({ id: "00", status: "open", body: "# Ok\n" });
      const cleanCheck = await client.checkGraph();
      assert.deepStrictEqual(cleanCheck, {
        ok: true,
        ticketGraphId: graph.ticketGraphId,
        configPath: graph.configPath,
        ticketCount: 1,
        issues: [],
      });

      const issuesDir = path.join(root, "issues");
      const badFiles: Record<string, string> = {
        "01-bad-status.md":
          '---\nid: "01"\nstatus: ""\nblocked_by: []\n---\n# Bad status\n',
        "01b-flow-status.md":
          '---\nid: "01b"\nstatus: [open]\nblocked_by: []\n---\n# Flow status\n',
        "02-bad-deps.md":
          '---\nid: "02"\nstatus: "open"\nblocked_by: 00\n---\n# Bad deps\n',
        "02b-bad-block-deps.md":
          '---\nid: "02b"\nstatus: "open"\nblocked_by:\n  - "00"\n  not_item: true\n---\n# Bad block item\n',
        "bad-frontmatter.md":
          '---\nid: "bad"\nstatus: "open"\n# unterminated\n',
        "03-dup-a.md":
          '---\nid: "03"\nstatus: "open"\nblocked_by: []\n---\n# Dup A\n',
        "03-dup-b.md":
          '---\nid: "03"\nstatus: ""\nblocked_by: []\n---\n# Dup B invalid status\n',
        "04-missing-ref.md":
          '---\nid: "04"\nstatus: "open"\nblocked_by: ["99"]\n---\n# Missing ref\n',
        "05-self-dep.md":
          '---\nid: "05"\nstatus: "open"\nblocked_by: ["05"]\n---\n# Self dep\n',
        "06-cyc.md":
          '---\nid: "06"\nstatus: "open"\nblocked_by: ["07"]\n---\n# Cyc 6\n',
        "07-cyc.md":
          '---\nid: "07"\nstatus: "open"\nblocked_by: ["08"]\n---\n# Cyc 7\n',
        "08-cyc.md":
          '---\nid: "08"\nstatus: "open"\nblocked_by: ["06"]\n---\n# Cyc 8\n',
        "legacy.md": "---\nstatus: open\nblocked_by: []\n---\n# Legacy\n",
      };
      const snapshots = new Map<string, { content: string; mtimeMs: number }>();
      for (const [name, content] of Object.entries(badFiles)) {
        const filePath = path.join(issuesDir, name);
        writeFileSync(filePath, content, "utf8");
        snapshots.set(filePath, {
          content,
          mtimeMs: statSync(filePath).mtimeMs,
        });
      }

      const checked = await client.checkGraph();
      assert.equal(checked.ok, false);
      assert.equal(checked.ticketGraphId, graph.ticketGraphId);
      assert.equal(checked.configPath, graph.configPath);

      const findIssue = (
        predicate: (issue: (typeof checked.issues)[number]) => boolean,
      ) => checked.issues.find(predicate);

      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "TICKET_FILE_INVALID" &&
            issue.ticketId === "01" &&
            issue.field === "status" &&
            issue.filePath === path.join(issuesDir, "01-bad-status.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "TICKET_FILE_INVALID" &&
            issue.ticketId === "01b" &&
            issue.field === "status" &&
            issue.filePath === path.join(issuesDir, "01b-flow-status.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "TICKET_FILE_INVALID" &&
            issue.ticketId === "02" &&
            issue.field === "blocked_by" &&
            issue.filePath === path.join(issuesDir, "02-bad-deps.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "TICKET_FILE_INVALID" &&
            issue.ticketId === "02b" &&
            issue.field === "blocked_by" &&
            issue.filePath === path.join(issuesDir, "02b-bad-block-deps.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "TICKET_FILE_INVALID" &&
            issue.field === "frontmatter" &&
            issue.filePath === path.join(issuesDir, "bad-frontmatter.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "DUPLICATE_TICKET_ID" &&
            issue.ticketId === "03" &&
            issue.field === "id",
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "TICKET_FILE_INVALID" &&
            issue.ticketId === "03" &&
            issue.field === "status" &&
            issue.filePath === path.join(issuesDir, "03-dup-b.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "MISSING_PREREQUISITE" &&
            issue.ticketId === "04" &&
            issue.field === "blocked_by" &&
            issue.filePath === path.join(issuesDir, "04-missing-ref.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "SELF_DEPENDENCY" &&
            issue.ticketId === "05" &&
            issue.field === "blocked_by" &&
            JSON.stringify(issue.cyclePath) === JSON.stringify(["05", "05"]) &&
            issue.filePath === path.join(issuesDir, "05-self-dep.md"),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "DEPENDENCY_CYCLE" &&
            issue.field === "blocked_by" &&
            JSON.stringify(issue.cyclePath) ===
              JSON.stringify(["06", "07", "08", "06"]),
        ),
      );
      assert.ok(
        findIssue(
          (issue) =>
            issue.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT" &&
            issue.field === "id" &&
            issue.filePath === path.join(issuesDir, "legacy.md"),
        ),
      );

      for (const [filePath, snap] of snapshots.entries()) {
        assert.equal(readFileSync(filePath, "utf8"), snap.content);
        assert.equal(statSync(filePath).mtimeMs, snap.mtimeMs);
      }

      // Missing config must still fail loudly.
      await assert.rejects(
        () => client.checkGraph({ configPath: "missing.json" }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "not_found" &&
          error.code === "GRAPH_CONFIG_NOT_FOUND",
      );
    });
  });

  void it("updates status freely, preserves unrelated frontmatter, CRLF/LF, comments, and body, and refuses ambiguous multi-ticket writes", async () => {
    await withTempDir(async (root) => {
      const client = createTicketsClient({ cwd: root });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["shipped"],
      });

      await client.createTicket({ id: "A", status: "open", body: "# A\n" });
      await client.createTicket({
        id: "B",
        status: "open",
        blockedBy: ["A"],
        body: "# B\n",
      });
      await client.createTicket({
        id: "C",
        status: "open",
        blockedBy: ["B"],
        body: "# C\n",
      });

      // Replace B with custom CRLF, unknown nested keys, inline comment, and body horizontal rule.
      const bPath = path.join(root, "issues", "B.md");
      const bOriginal = [
        "---",
        'id: "B"',
        "owner: maintainer",
        'status: "open"  # keep note',
        "meta:",
        "  priority: high",
        "  tags: [core, v2]",
        "blocked_by:",
        '  - "A"',
        "",
        "extra_flag: true",
        "---",
        "",
        "# B",
        "",
        "Line with horizontal rule:",
        "",
        "---",
        "",
        "Tail stays untouched.",
      ].join("\r\n");
      writeFileSync(bPath, bOriginal, "utf8");

      // Complete B while A is still open (no override required).
      const completedB = await client.updateTicketStatus({
        ticketIds: ["B"],
        status: "shipped",
      });
      assert.equal(completedB.status, "shipped");
      assert.deepStrictEqual(completedB.items, [
        {
          ticketId: "B",
          filePath: bPath,
          beforeStatus: "open",
          afterStatus: "shipped",
          completed: true,
          fileWritten: true,
        },
      ]);
      const bExpectedAfterComplete = bOriginal.replace(
        'status: "open"  # keep note',
        'status: "shipped"  # keep note',
      );
      assert.equal(readFileSync(bPath, "utf8"), bExpectedAfterComplete);

      assert.deepStrictEqual(
        (await client.showTicket({ ticketId: "C" })).ticket
          .unfinishedDirectPrerequisites,
        [],
      );
      assert.deepStrictEqual(
        (await client.listTickets({ filter: "unblocked" })).items.map(
          (item) => item.id,
        ),
        ["A", "C"],
      );

      // Idempotent status update leaves file untouched.
      const mtimeAfterComplete = statSync(bPath).mtimeMs;
      const noopB = await client.updateTicketStatus({
        ticketIds: ["B"],
        status: "shipped",
      });
      assert.equal(noopB.items[0]?.fileWritten, false);
      assert.equal(statSync(bPath).mtimeMs, mtimeAfterComplete);

      // Reopen B to an arbitrary caller-chosen status string; C lists B again.
      const reopenedB = await client.updateTicketStatus({
        ticketIds: ["B"],
        status: "reopened-for-fix",
      });
      assert.equal(reopenedB.items[0]?.completed, false);
      assert.equal(reopenedB.items[0]?.fileWritten, true);
      assert.equal(
        readFileSync(bPath, "utf8"),
        bOriginal.replace(
          'status: "open"  # keep note',
          'status: "reopened-for-fix"  # keep note',
        ),
      );
      assert.deepStrictEqual(
        (await client.showTicket({ ticketId: "C" })).ticket
          .unfinishedDirectPrerequisites,
        ["B"],
      );

      // Multi-ticket write validates ALL targets before modifying any file.
      const aPath = path.join(root, "issues", "A.md");
      const aBefore = readFileSync(aPath, "utf8");
      writeFileSync(
        path.join(root, "issues", "dup-1.md"),
        '---\nid: "DUP"\nstatus: "open"\n---\n# Dup 1\n',
        "utf8",
      );
      writeFileSync(
        path.join(root, "issues", "dup-2.md"),
        '---\nid: "DUP"\nstatus: "open"\n---\n# Dup 2\n',
        "utf8",
      );
      await assert.rejects(
        () =>
          client.updateTicketStatus({
            ticketIds: ["A", "DUP"],
            status: "shipped",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "state_conflict" &&
          error.code === "DUPLICATE_TICKET_ID",
      );
      assert.equal(readFileSync(aPath, "utf8"), aBefore);

      // Updating unrelated A and C succeeds even while duplicate DUP exists.
      const updatedAC = await client.updateTicketStatus({
        ticketIds: ["A", "C"],
        status: "reviewing",
      });
      assert.deepStrictEqual(
        updatedAC.items.map((item) => ({
          ticketId: item.ticketId,
          beforeStatus: item.beforeStatus,
          afterStatus: item.afterStatus,
          completed: item.completed,
        })),
        [
          {
            ticketId: "A",
            beforeStatus: "open",
            afterStatus: "reviewing",
            completed: false,
          },
          {
            ticketId: "C",
            beforeStatus: "open",
            afterStatus: "reviewing",
            completed: false,
          },
        ],
      );

      await assert.rejects(
        () =>
          client.updateTicketStatus({
            ticketIds: ["A", "A"],
            status: "open",
          }),
        (error: unknown) =>
          isStarTicketsError(error) && error.category === "invalid_argument",
      );
      await assert.rejects(
        () =>
          client.updateTicketStatus({
            ticketIds: [],
            status: "open",
          }),
        (error: unknown) =>
          isStarTicketsError(error) && error.category === "invalid_argument",
      );
    });
  });

  void it("updates or clears dependencies with cycle/self/missing/ambiguity protection while tolerating unrelated graph errors", async () => {
    await withTempDir(async (root) => {
      const client = createTicketsClient({ cwd: root });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      await client.createTicket({ id: "14", status: "open", body: "# 14\n" });
      await client.createTicket({
        id: "15",
        status: "open",
        blockedBy: ["14"],
        body: "# 15\n",
      });
      await client.createTicket({ id: "16", status: "open", body: "# 16\n" });

      // Customize 15 with LF, unknown key, block sequence blocked_by with blank line before next key.
      const path15 = path.join(root, "issues", "15.md");
      const original15 = [
        "---",
        'id: "15"',
        'status: "open"',
        "owner: planner",
        "blocked_by: # deps note",
        '  - "14"',
        "",
        "note: keep-me",
        "---",
        "",
        "# 15",
        "",
        "Body stays exact.\n",
      ].join("\n");
      writeFileSync(path15, original15, "utf8");

      // Introduce unrelated structural errors across the graph.
      const issuesDir = path.join(root, "issues");
      writeFileSync(
        path.join(issuesDir, "legacy.md"),
        "---\nstatus: open\n---\n# Legacy\n",
        "utf8",
      );
      writeFileSync(
        path.join(issuesDir, "broken.md"),
        '---\nid: "80"\nstatus: ""\n---\n# Broken\n',
        "utf8",
      );
      writeFileSync(
        path.join(issuesDir, "dup-a.md"),
        '---\nid: "90"\nstatus: "open"\n---\n# Dup A\n',
        "utf8",
      );
      writeFileSync(
        path.join(issuesDir, "dup-b.md"),
        '---\nid: "90"\nstatus: "open"\n---\n# Dup B\n',
        "utf8",
      );
      writeFileSync(
        path.join(issuesDir, "70.md"),
        '---\nid: "70"\nstatus: "open"\nblocked_by: ["71"]\n---\n# 70\n',
        "utf8",
      );
      writeFileSync(
        path.join(issuesDir, "71.md"),
        '---\nid: "71"\nstatus: "open"\nblocked_by: ["70"]\n---\n# 71\n',
        "utf8",
      );

      // Set backfilled 16 as prerequisite of 15 without renumbering and while unrelated errors remain.
      const setRes = await client.updateTicketDeps({
        ticketId: "15",
        blockedBy: ["16"],
      });
      assert.deepStrictEqual(setRes, {
        ticketGraphId: setRes.ticketGraphId,
        configPath: setRes.configPath,
        ticketId: "15",
        filePath: path15,
        beforeBlockedBy: ["14"],
        afterBlockedBy: ["16"],
        fileWritten: true,
      });
      assert.equal(
        readFileSync(path15, "utf8"),
        original15.replace(
          'blocked_by: # deps note\n  - "14"',
          'blocked_by: ["16"] # deps note',
        ),
      );

      // Reject self-dep, missing prereq, ambiguous target/prereq, and new cycle 16 -> 15 -> 16.
      await assert.rejects(
        () => client.updateTicketDeps({ ticketId: "15", blockedBy: ["15"] }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "SELF_DEPENDENCY" &&
          error.details?.field === "blocked_by",
      );
      await assert.rejects(
        () => client.updateTicketDeps({ ticketId: "15", blockedBy: ["999"] }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "MISSING_PREREQUISITE" &&
          error.details?.field === "blocked_by",
      );
      await assert.rejects(
        () => client.updateTicketDeps({ ticketId: "90", blockedBy: [] }),
        (error: unknown) =>
          isStarTicketsError(error) && error.code === "DUPLICATE_TICKET_ID",
      );
      await assert.rejects(
        () => client.updateTicketDeps({ ticketId: "15", blockedBy: ["90"] }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "DUPLICATE_TICKET_ID" &&
          error.details?.field === "blocked_by",
      );
      await assert.rejects(
        () => client.updateTicketDeps({ ticketId: "16", blockedBy: ["15"] }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "DEPENDENCY_CYCLE" &&
          error.details?.field === "blocked_by" &&
          JSON.stringify(error.details?.cyclePath) ===
            JSON.stringify(["16", "15", "16"]),
      );

      // Pointing 15 at an existing unrelated cycle (70 <-> 71) does not create a cycle through 15 and does not loop.
      const pointIntoUnrelated = await client.updateTicketDeps({
        ticketId: "15",
        blockedBy: ["70"],
      });
      assert.deepStrictEqual(pointIntoUnrelated.afterBlockedBy, ["70"]);

      // Clearing 70 breaks the pre-existing cycle; re-checking reports only the remaining unrelated errors.
      const clear70 = await client.updateTicketDeps({
        ticketId: "70",
        blockedBy: [],
      });
      assert.deepStrictEqual(clear70.beforeBlockedBy, ["71"]);
      assert.deepStrictEqual(clear70.afterBlockedBy, []);

      // Clear 15's deps; also test inserting blocked_by when omitted in frontmatter.
      const clear15 = await client.updateTicketDeps({
        ticketId: "15",
        blockedBy: [],
      });
      assert.equal(clear15.fileWritten, true);
      assert.equal(
        readFileSync(path15, "utf8"),
        original15.replace(
          'blocked_by: # deps note\n  - "14"',
          "blocked_by: [] # deps note",
        ),
      );
      const clear15Noop = await client.updateTicketDeps({
        ticketId: "15",
        blockedBy: [],
      });
      assert.equal(clear15Noop.fileWritten, false);

      const path14 = path.join(issuesDir, "14.md");
      writeFileSync(
        path14,
        '---\r\nid: "14"\r\nstatus: "open"\r\nowner: no-deps-key\r\n---\r\n# 14\r\n',
        "utf8",
      );
      await client.updateTicketDeps({ ticketId: "14", blockedBy: ["16"] });
      assert.equal(
        readFileSync(path14, "utf8"),
        '---\r\nid: "14"\r\nstatus: "open"\r\nblocked_by: ["16"]\r\nowner: no-deps-key\r\n---\r\n# 14\r\n',
      );

      const checkAfter = await client.checkGraph();
      assert.equal(checkAfter.ok, false);
      assert.equal(
        checkAfter.issues.some((issue) => issue.code === "DEPENDENCY_CYCLE"),
        false,
      );
      assert.equal(
        checkAfter.issues.some(
          (issue) => issue.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
        ),
        true,
      );
      assert.equal(
        checkAfter.issues.some((issue) => issue.code === "DUPLICATE_TICKET_ID"),
        true,
      );
    });
  });
});
