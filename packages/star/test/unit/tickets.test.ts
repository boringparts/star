import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  cpSync,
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
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createStarClient } from "../../src/client/client.ts";
import {
  createTicketsClient,
  isStarTicketsError,
} from "../../src/tickets/index.ts";

const TICKETS_SDK_ENTRY = fileURLToPath(
  new URL("../../src/tickets/index.ts", import.meta.url),
);

function withTempDir(
  fn: (dir: string, stateDir: string) => Promise<void> | void,
): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), "star-tickets-unit-"));
  const stateDir = mkdtempSync(path.join(tmpdir(), "star-tickets-state-"));
  return Promise.resolve()
    .then(() => fn(dir, stateDir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    });
}

void describe("local ticket graph SDK", () => {
  void it("initializes graphs with distinct stable IDs and minimal project files", async () => {
    await withTempDir(async (root, stateDir) => {
      const firstDir = path.join(root, "graph-a");
      const secondDir = path.join(root, "graph-b");
      const firstClient = createTicketsClient({ cwd: firstDir, stateDir });
      const secondClient = createTicketsClient({ cwd: secondDir, stateDir });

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
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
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
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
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
    await withTempDir(async (root, stateDir) => {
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
      const schemaClient = createTicketsClient({ cwd: schemaDir, stateDir });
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
      const historyClient = createTicketsClient({
        cwd: historySiblingDir,
        stateDir,
      });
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
      const legacyTicketClient = createTicketsClient({
        cwd: legacyTicketDir,
        stateDir,
      });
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
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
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
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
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
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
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
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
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
      assert.equal(completedB.historyRecorded, true);
      assert.deepStrictEqual(completedB.items, [
        {
          ticketId: "B",
          filePath: bPath,
          beforeStatus: "open",
          afterStatus: "shipped",
          completed: true,
          fileWritten: true,
          fileState: "written",
          historyState: "recorded",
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
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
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
        fileState: "written",
        historyRecorded: true,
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
      assert.equal(clear15.fileState, "written");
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
      assert.equal(clear15Noop.fileState, "unchanged");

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

  void it("records graph init and created ticket content in external tickets.sqlite without polluting node state or adding read observations", async () => {
    await withTempDir(async (root) => {
      const projectDir = path.join(root, "project");
      const stateDir = path.join(root, "state");
      mkdirSync(projectDir, { recursive: true });
      const client = createTicketsClient({ cwd: projectDir, stateDir });

      const initRes = await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      assert.equal(initRes.historyRecorded, true);
      assert.equal(initRes.historyGap, undefined);

      // Pure read before any tickets exist adds no observations.
      assert.deepStrictEqual((await client.listTickets()).items, []);
      assert.equal((await client.checkGraph()).ok, true);

      const created = await client.createTicket({
        id: "01",
        status: "open",
        blockedBy: [],
        body: "# First Ticket\n\nSnapshot body v1.\n",
      });
      assert.equal(created.historyRecorded, true);
      assert.equal(created.historyGap, undefined);

      // Only tickets.sqlite exists in stateDir (no star.sqlite, node-identity.json, or config.json).
      const stateEntries = readdirSync(stateDir).toSorted();
      assert.ok(stateEntries.includes("tickets.sqlite"));
      assert.equal(stateEntries.includes("star.sqlite"), false);
      assert.equal(stateEntries.includes("node-identity.json"), false);
      assert.equal(stateEntries.includes("config.json"), false);

      // Project directory contains only config and tickets dir.
      assert.deepStrictEqual(readdirSync(projectDir).toSorted(), [
        "issues",
        "star-tickets.json",
      ]);

      const historyBeforeReads = await client.listHistory({
        includeContent: true,
      });
      assert.equal(historyBeforeReads.ticketGraphId, initRes.ticketGraphId);
      assert.equal(historyBeforeReads.items.length, 2);

      const createObs = historyBeforeReads.items[0]!;
      const initObs = historyBeforeReads.items[1]!;
      assert.equal(createObs.operation, "create");
      assert.equal(createObs.copyRoot, projectDir);
      assert.equal(createObs.configPath, initRes.configPath);
      assert.equal(createObs.completeness, "partial");
      assert.equal(createObs.resultStatus, "succeeded");
      assert.equal(createObs.archiveMode, "local_only");
      assert.match(createObs.factId, /^obs_[0-9a-f]{24}$/u);
      assert.equal(createObs.items.length, 1);
      assert.equal(createObs.items[0]?.ticketId, "01");
      assert.equal(createObs.items[0]?.fileState, "written");
      assert.equal(createObs.items[0]?.historyState, "recorded");
      assert.equal(createObs.items[0]?.statusBefore, undefined);
      assert.equal(createObs.items[0]?.statusAfter, "open");
      assert.deepStrictEqual(createObs.items[0]?.blockedByAfter, []);
      assert.equal(
        createObs.items[0]?.content,
        readFileSync(created.ticket.filePath, "utf8"),
      );
      assert.equal(createObs.items[0]?.metadata?.title, "First Ticket");
      assert.equal(createObs.items[0]?.metadata?.completed, false);

      assert.equal(initObs.operation, "init");
      assert.equal(initObs.copyRoot, projectDir);
      assert.equal(initObs.resultStatus, "succeeded");
      assert.deepStrictEqual(initObs.details, {
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      assert.equal(initObs.items.length, 0);

      // Pure reads (list, show, check, history) must never add observations.
      await client.listTickets();
      await client.showTicket({ ticketId: "01" });
      await client.checkGraph();
      const historyAfterReads = await client.listHistory();
      assert.equal(historyAfterReads.items.length, 2);
      assert.equal(historyAfterReads.items[0]?.items[0]?.content, undefined);
    });
  });

  void it("records before/after status and deps changes without capturing prerequisite tickets read during validation", async () => {
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      const prereq = await client.createTicket({
        id: "01",
        status: "open",
        body: "# Prereq 01\n\nOriginal prereq body.\n",
      });
      const target = await client.createTicket({
        id: "02",
        status: "open",
        body: "# Target 02\n\nTarget body.\n",
      });

      // Edit 01 directly like an editor (Star has NOT written this revision).
      const editedPrereqContent = readFileSync(
        prereq.ticket.filePath,
        "utf8",
      ).replace("Original prereq body.", "EDITOR-ONLY PREREQ TEXT");
      writeFileSync(prereq.ticket.filePath, editedPrereqContent, "utf8");

      // Update deps on 02 referencing 01; 01 is read only for dependency checking.
      const depsRes = await client.updateTicketDeps({
        ticketId: "02",
        blockedBy: ["01"],
      });
      assert.equal(depsRes.historyRecorded, true);
      assert.equal(depsRes.historyGap, undefined);

      // Update status on 02 (and unchanged status on 02).
      const statusRes = await client.updateTicketStatus({
        ticketIds: ["02"],
        status: "in-progress",
      });
      assert.equal(statusRes.historyRecorded, true);
      assert.equal(statusRes.historyGap, undefined);
      assert.equal(statusRes.items[0]?.fileState, "written");
      assert.equal(statusRes.items[0]?.historyState, "recorded");

      const noopStatusRes = await client.updateTicketStatus({
        ticketIds: ["02"],
        status: "in-progress",
      });
      assert.equal(noopStatusRes.historyRecorded, true);
      assert.equal(noopStatusRes.items[0]?.fileWritten, false);
      assert.equal(noopStatusRes.items[0]?.fileState, "unchanged");
      assert.equal(noopStatusRes.items[0]?.historyState, "recorded");

      // Clear deps on 02.
      const clearDepsRes = await client.updateTicketDeps({
        ticketId: "02",
        blockedBy: [],
      });
      assert.equal(clearDepsRes.historyRecorded, true);

      // Pre-acceptance rejections must add zero observations.
      const countBeforeRejections = (await client.listHistory()).items.length;
      await assert.rejects(() =>
        client.updateTicketDeps({ ticketId: "02", blockedBy: ["02"] }),
      );
      await assert.rejects(() =>
        client.updateTicketDeps({ ticketId: "02", blockedBy: ["99"] }),
      );
      await assert.rejects(() =>
        client.updateTicketStatus({ ticketIds: ["99"], status: "resolved" }),
      );
      await assert.rejects(() =>
        client.createTicket({ id: "02", status: "open" }),
      );
      assert.equal(
        (await client.listHistory()).items.length,
        countBeforeRejections,
      );

      // Verify exact history for 02 and confirm 01's editor-only text was never captured.
      const targetHistory = await client.listHistory({
        ticketId: "02",
        includeContent: true,
      });
      assert.deepStrictEqual(
        targetHistory.items.map((obs) => obs.operation),
        ["deps", "status", "status", "deps", "create"],
      );
      assert.deepStrictEqual(
        targetHistory.items[0]?.items[0]?.blockedByBefore,
        ["01"],
      );
      assert.deepStrictEqual(
        targetHistory.items[0]?.items[0]?.blockedByAfter,
        [],
      );
      assert.equal(targetHistory.items[1]?.items[0]?.fileState, "unchanged");
      assert.equal(
        targetHistory.items[1]?.items[0]?.statusBefore,
        "in-progress",
      );
      assert.equal(
        targetHistory.items[1]?.items[0]?.statusAfter,
        "in-progress",
      );
      assert.equal(targetHistory.items[2]?.items[0]?.statusBefore, "open");
      assert.equal(
        targetHistory.items[2]?.items[0]?.statusAfter,
        "in-progress",
      );
      assert.deepStrictEqual(
        targetHistory.items[3]?.items[0]?.blockedByBefore,
        [],
      );
      assert.deepStrictEqual(targetHistory.items[3]?.items[0]?.blockedByAfter, [
        "01",
      ]);
      assert.equal(
        targetHistory.items[3]?.items[0]?.content?.includes("blocked_by:"),
        true,
      );
      assert.equal(
        targetHistory.items[3]?.items[0]?.content?.includes('["01"]'),
        true,
      );

      const prereqHistory = await client.listHistory({
        ticketId: "01",
        includeContent: true,
      });
      assert.equal(prereqHistory.items.length, 1);
      assert.equal(prereqHistory.items[0]?.operation, "create");
      assert.equal(
        prereqHistory.items[0]?.items[0]?.content?.includes(
          "EDITOR-ONLY PREREQ TEXT",
        ),
        false,
      );
      const allHistory = await client.listHistory({ includeContent: true });
      assert.equal(
        JSON.stringify(allHistory).includes("EDITOR-ONLY PREREQ TEXT"),
        false,
      );
      assert.equal(existsSync(target.ticket.filePath), true);
    });
  });

  void it("isolates same IDs across graphs, tracks moved/deleted worktrees, isolates fresh stateDir copies, and excludes secrets/env/argv", async () => {
    await withTempDir(async (root, stateDir) => {
      const secretToken = "super-secret-ingest-token-value-12345";
      const unrelatedEnvVal = "unrelated-env-dump-canary-67890";
      const env = {
        STAR_HUB_INGEST_URL: "https://hub.example.test",
        STAR_HUB_INGEST_TOKEN: secretToken,
        MY_PRIVATE_ENV_CANARY: unrelatedEnvVal,
      };
      const graphADir = path.join(root, "graph-a");
      const graphBDir = path.join(root, "graph-b");
      const movedADir = path.join(root, "graph-a-moved");
      const copiedADir = path.join(root, "graph-a-copy");
      const freshStateDir = path.join(root, "fresh-state");
      mkdirSync(graphADir, { recursive: true });
      mkdirSync(graphBDir, { recursive: true });

      const clientA = createTicketsClient({ cwd: graphADir, stateDir, env });
      const clientB = createTicketsClient({ cwd: graphBDir, stateDir, env });

      const graphA = await clientA.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      const starClient = createStarClient({ stateDir, env });
      try {
        const graphB = await clientB.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["done"],
        });

        await clientA.createTicket({
          id: "01",
          status: "open",
          body: "# Graph A Ticket 01\n",
        });
        await clientB.createTicket({
          id: "01",
          status: "open",
          body: "# Graph B Ticket 01\n",
        });
        await clientA.createTicket({
          id: "1",
          status: "open",
          body: "# Graph A Ticket Unpadded 1\n",
        });

        // Move graph A directory and update ticket 01 from the new path.
        renameSync(graphADir, movedADir);
        const movedClientA = createTicketsClient({
          cwd: movedADir,
          stateDir,
          env,
        });
        await movedClientA.updateTicketStatus({
          ticketIds: ["01"],
          status: "resolved",
        });

        // Copy graph A to a fresh stateDir environment: current files visible, zero old history.
        cpSync(movedADir, copiedADir, { recursive: true });
        const freshClient = createTicketsClient({
          cwd: copiedADir,
          stateDir: freshStateDir,
        });
        assert.equal(
          (await freshClient.showTicket({ ticketId: "01" })).ticket.status,
          "resolved",
        );
        const freshHistory = await freshClient.listHistory({
          includeContent: true,
        });
        assert.equal(freshHistory.ticketGraphId, graphA.ticketGraphId);
        assert.deepStrictEqual(freshHistory.items, []);
        assert.equal(existsSync(freshStateDir), false);

        // Delete original moved worktree; original stateDir still serves full history by graphId.
        rmSync(movedADir, { recursive: true, force: true });
        assert.equal(existsSync(movedADir), false);

        const histA01 = await movedClientA.listHistory({
          graphId: graphA.ticketGraphId,
          ticketId: "01",
          includeContent: true,
        });
        assert.equal(histA01.items.length, 2);
        assert.equal(histA01.items[0]?.copyRoot, movedADir);
        assert.equal(histA01.items[1]?.copyRoot, graphADir);
        assert.equal(
          histA01.items[1]?.items[0]?.content?.includes("Graph A Ticket 01"),
          true,
        );

        // Distinct ticket 1 (unpadded) and distinct graph B ticket 01 never collide.
        const histA1 = await movedClientA.listHistory({
          graphId: graphA.ticketGraphId,
          ticketId: "1",
          includeContent: true,
        });
        assert.equal(histA1.items.length, 1);
        assert.equal(
          histA1.items[0]?.items[0]?.content?.includes(
            "Graph A Ticket Unpadded 1",
          ),
          true,
        );

        const histB01 = await clientB.listHistory({
          ticketId: "01",
          includeContent: true,
        });
        assert.equal(histB01.ticketGraphId, graphB.ticketGraphId);
        assert.equal(histB01.items.length, 1);
        assert.equal(
          histB01.items[0]?.items[0]?.content?.includes("Graph B Ticket 01"),
          true,
        );

        // Business records must never contain secrets, env dumps, or raw argv.
        const serialized = JSON.stringify([histA01, histA1, histB01]);
        assert.equal(serialized.includes(secretToken), false);
        assert.equal(serialized.includes(unrelatedEnvVal), false);
        assert.equal(serialized.includes(process.execPath), false);
        assert.equal(serialized.includes("--test-reporter"), false);
        assert.equal(histA01.items[0]?.archiveMode, "hub");
        assert.equal(
          histA01.items[0]?.archiveHubUrl,
          "https://hub.example.test",
        );
      } finally {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          const stopped = await starClient.stopDaemon().catch(() => undefined);
          if (stopped?.stopped && !stopped.alreadyStopped) {
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
      }
    });
  });

  void it("avoids deleted historical IDs during auto-allocation, splits manual renames, resumes manually reused IDs, and paginates with scoped cursors", async () => {
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
      const graph = await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      const first = await client.createTicket({
        status: "open",
        body: "# First\n",
      });
      const second = await client.createTicket({
        status: "open",
        body: "# Second\n",
      });
      assert.equal(first.ticket.id, "01");
      assert.equal(second.ticket.id, "02");

      // Delete ticket 02 from disk; auto-ID must skip 02 and allocate 03.
      rmSync(second.ticket.filePath);
      const third = await client.createTicket({
        status: "open",
        body: "# Third\n",
      });
      assert.equal(third.ticket.id, "03");

      // Manually rename 03 -> 09 in frontmatter: 03 keeps old history, 09 is a new ticket.
      writeFileSync(
        third.ticket.filePath,
        readFileSync(third.ticket.filePath, "utf8").replace(
          'id: "03"',
          'id: "09"',
        ),
        "utf8",
      );
      await client.updateTicketStatus({ ticketIds: ["09"], status: "review" });
      assert.equal(
        (await client.listHistory({ ticketId: "03" })).items.length,
        1,
      );
      const hist09 = await client.listHistory({ ticketId: "09" });
      assert.equal(hist09.items.length, 1);
      assert.equal(hist09.items[0]?.operation, "status");

      // Manually reuse deleted old ID 02: allowed and resumes 02's history.
      await client.createTicket({
        id: "02",
        status: "open",
        body: "# Reused Second\n",
      });
      const hist02 = await client.listHistory({
        ticketId: "02",
        includeContent: true,
      });
      assert.equal(hist02.items.length, 2);
      assert.equal(
        hist02.items[0]?.items[0]?.content?.includes("Reused Second"),
        true,
      );
      assert.equal(
        hist02.items[1]?.items[0]?.content?.includes("# Second"),
        true,
      );

      // Next auto-ID skips both on-disk 09 and historical IDs.
      const tenth = await client.createTicket({
        status: "open",
        body: "# Tenth\n",
      });
      assert.equal(tenth.ticket.id, "10");

      // Paginate entire graph history with limit=2 and verify exact union with no duplicates/gaps.
      const fullHistory = await client.listHistory({ limit: 50 });
      assert.equal(fullHistory.nextCursor, undefined);
      const pagedIds: string[] = [];
      let cursor: string | undefined;
      for (;;) {
        const page = await client.listHistory({ limit: 2, cursor });
        for (const obs of page.items) {
          pagedIds.push(obs.observationId);
        }
        if (page.nextCursor === undefined) {
          break;
        }
        cursor = page.nextCursor;
      }
      assert.deepStrictEqual(
        pagedIds,
        fullHistory.items.map((obs) => obs.observationId),
      );

      // Reject malformed cursor and cursor reused with a different ticketId or graphId.
      const firstPage = await client.listHistory({ limit: 1 });
      assert.ok(firstPage.nextCursor !== undefined);
      await assert.rejects(
        () => client.listHistory({ cursor: "not-a-valid-cursor" }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_CURSOR",
      );
      await assert.rejects(
        () =>
          client.listHistory({
            ticketId: "01",
            cursor: firstPage.nextCursor,
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_CURSOR",
      );
      await assert.rejects(
        () =>
          client.listHistory({
            graphId: "tg_000000000000000000000000",
            cursor: firstPage.nextCursor,
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_CURSOR",
      );
      await assert.rejects(
        () =>
          client.listHistory({
            configPath: "star-tickets.json",
            graphId: graph.ticketGraphId,
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_ARGUMENT",
      );
    });
  });

  void it("records post-acceptance write failures and reports history gaps without rolling back written files or touching legacy/corrupt state", async () => {
    await withTempDir(async (root, stateDir) => {
      // 1. Post-acceptance init failure (ENOTDIR on ticketsDir under a regular file).
      const initFailDir = path.join(root, "init-fail");
      mkdirSync(initFailDir, { recursive: true });
      writeFileSync(path.join(initFailDir, "not-a-dir"), "blocker\n", "utf8");
      const initFailClient = createTicketsClient({
        cwd: initFailDir,
        stateDir,
      });
      let failedInitGraphId: string | undefined;
      await assert.rejects(
        () =>
          initFailClient.initGraph({
            ticketsDir: "not-a-dir/issues",
            completedStatuses: ["resolved"],
          }),
        (error: unknown) => {
          if (
            !isStarTicketsError(error) ||
            error.category !== "storage_error" ||
            error.details?.fileWritten !== false ||
            error.details?.historyRecorded !== true ||
            typeof error.details?.ticketGraphId !== "string"
          ) {
            return false;
          }
          failedInitGraphId = error.details.ticketGraphId;
          return true;
        },
      );
      assert.ok(failedInitGraphId !== undefined);
      const failedInitHistory = await initFailClient.listHistory({
        graphId: failedInitGraphId,
      });
      assert.equal(failedInitHistory.items.length, 1);
      assert.equal(failedInitHistory.items[0]?.operation, "init");
      assert.equal(failedInitHistory.items[0]?.resultStatus, "failed");
      assert.equal(
        failedInitHistory.items[0]?.details?.error?.code,
        "TICKET_STORAGE_ERROR",
      );

      // 2. Post-acceptance create failure (ENOTDIR under a regular file in issues/).
      const projectDir = path.join(root, "project");
      mkdirSync(projectDir, { recursive: true });
      const client = createTicketsClient({ cwd: projectDir, stateDir });
      const graph = await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      writeFileSync(
        path.join(projectDir, "issues", "blocker"),
        "not a dir\n",
        "utf8",
      );
      await assert.rejects(
        () =>
          client.createTicket({
            id: "55",
            status: "open",
            filename: "blocker/55.md",
            body: "# Unwritable\n",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "storage_error" &&
          error.details?.fileWritten === false &&
          error.details?.historyRecorded === true,
      );
      const failedCreateHistory = await client.listHistory({ ticketId: "55" });
      assert.equal(failedCreateHistory.items.length, 1);
      assert.equal(failedCreateHistory.items[0]?.resultStatus, "failed");
      assert.equal(failedCreateHistory.items[0]?.items[0]?.fileState, "failed");
      assert.equal(
        failedCreateHistory.items[0]?.items[0]?.historyState,
        "recorded",
      );
      // Failed create must not consume ID 55 in auto-allocation registry.
      const autoAfterFail = await client.createTicket({
        status: "open",
        body: "# Auto 01\n",
      });
      assert.equal(autoAfterFail.ticket.id, "01");

      // 3. Corrupt tickets.sqlite: file writes succeed, files stay on disk, historyGap reported, corrupt DB untouched.
      const corruptStateDir = path.join(root, "corrupt-state");
      mkdirSync(corruptStateDir, { recursive: true });
      const corruptDbPath = path.join(corruptStateDir, "tickets.sqlite");
      const corruptBytes = "this-is-not-a-valid-sqlite-database";
      writeFileSync(corruptDbPath, corruptBytes, "utf8");
      const corruptClient = createTicketsClient({
        cwd: projectDir,
        stateDir: corruptStateDir,
      });
      const createdWithGap = await corruptClient.createTicket({
        id: "02",
        status: "open",
        body: "# Kept on disk\n",
      });
      assert.equal(createdWithGap.fileWritten, true);
      assert.equal(createdWithGap.historyRecorded, false);
      assert.equal(createdWithGap.historyGap?.code, "TICKET_HISTORY_CORRUPT");
      assert.equal(existsSync(createdWithGap.ticket.filePath), true);
      assert.equal(readFileSync(corruptDbPath, "utf8"), corruptBytes);

      const statusWithGap = await corruptClient.updateTicketStatus({
        ticketIds: ["01", "02"],
        status: "resolved",
      });
      assert.equal(statusWithGap.historyRecorded, false);
      assert.equal(statusWithGap.historyGap?.code, "TICKET_HISTORY_CORRUPT");
      assert.deepStrictEqual(
        statusWithGap.items.map((item) => ({
          id: item.ticketId,
          fileWritten: item.fileWritten,
          fileState: item.fileState,
          historyState: item.historyState,
          hasGap: item.historyGap?.code === "TICKET_HISTORY_CORRUPT",
        })),
        [
          {
            id: "01",
            fileWritten: true,
            fileState: "written",
            historyState: "failed",
            hasGap: true,
          },
          {
            id: "02",
            fileWritten: true,
            fileState: "written",
            historyState: "failed",
            hasGap: true,
          },
        ],
      );
      assert.equal(
        (await corruptClient.showTicket({ ticketId: "02" })).ticket.status,
        "resolved",
      );
      await assert.rejects(
        () => corruptClient.listHistory({ graphId: graph.ticketGraphId }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "storage_error" &&
          error.code === "TICKET_HISTORY_CORRUPT",
      );

      // 4. Legacy 0.2.0 state dir: rejected upfront before modifying Markdown or touching legacy files.
      const legacyStateDir = path.join(root, "legacy-state");
      mkdirSync(legacyStateDir, { recursive: true });
      const legacyIdentityPath = path.join(
        legacyStateDir,
        "node-identity.json",
      );
      const legacyIdentityRaw = JSON.stringify({
        schemaVersion: 1,
        nodeId: "old-node",
        initializedAt: "2026-01-01T00:00:00.000Z",
      });
      writeFileSync(legacyIdentityPath, legacyIdentityRaw, "utf8");
      const legacyClient = createTicketsClient({
        cwd: projectDir,
        stateDir: legacyStateDir,
      });
      await assert.rejects(
        () =>
          legacyClient.updateTicketDeps({
            ticketId: "02",
            blockedBy: ["01"],
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "state_conflict" &&
          error.code === "LEGACY_STATE_DIR_UNSUPPORTED",
      );
      assert.deepStrictEqual(
        (await legacyClient.showTicket({ ticketId: "02" })).ticket.blockedBy,
        [],
      );
      assert.deepStrictEqual(readdirSync(legacyStateDir), [
        "node-identity.json",
      ]);
      assert.equal(readFileSync(legacyIdentityPath, "utf8"), legacyIdentityRaw);
      await assert.rejects(
        () => legacyClient.listHistory({ graphId: graph.ticketGraphId }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "state_conflict" &&
          error.code === "LEGACY_STATE_DIR_UNSUPPORTED",
      );

      // 5. tickets.sqlite target is a directory (unwritable history target): file stays written with gap.
      const dirDbState = path.join(root, "dir-db-state");
      mkdirSync(path.join(dirDbState, "tickets.sqlite"), { recursive: true });
      const dirDbClient = createTicketsClient({
        cwd: projectDir,
        stateDir: dirDbState,
      });
      const createDirDb = await dirDbClient.createTicket({
        id: "03",
        status: "open",
        body: "# Dir DB gap\n",
      });
      assert.equal(createDirDb.fileWritten, true);
      assert.equal(createDirDb.historyRecorded, false);
      assert.equal(createDirDb.historyGap?.code, "TICKET_HISTORY_UNAVAILABLE");
      assert.equal(existsSync(createDirDb.ticket.filePath), true);
    });
  });

  void it("batch-creates and backfills tickets mixing explicit leading-zero IDs, auto-allocated IDs skipping history and batch reservations, and forward/backward ref links", async () => {
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
      const graph = await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      const old01 = await client.createTicket({
        id: "01",
        status: "resolved",
        body: "# Existing 01\n\nKeep verbatim.\n",
      });
      const deleted02 = await client.createTicket({
        id: "02",
        status: "open",
        blockedBy: ["01"],
        body: "# Deleted 02\n",
      });
      rmSync(deleted02.ticket.filePath);
      const old01Content = readFileSync(old01.ticket.filePath, "utf8");
      const old01Mtime = statSync(old01.ticket.filePath).mtimeMs;

      // Batch mixes:
      // - unpadded explicit "1" (distinct from existing "01") referencing forward ref "ui"
      // - auto ticket with ref "db" (must skip on-disk "01", historical "02", and batch explicit "05")
      // - explicit "05" with ref "api" depending on "db" and existing "01"
      // - auto ticket with ref "ui" in a custom subdir depending on "api" and "1"
      const batchRes = await client.batchCreateTickets({
        tickets: [
          {
            ref: "one",
            id: "1",
            status: "open",
            blockedBy: ["db"],
            body: "# Unpadded 1\n",
          },
          {
            ref: "db",
            status: "open",
            blockedBy: ["01"],
            body: "# DB layer\n",
          },
          {
            ref: "api",
            id: "05",
            status: "in-progress",
            blockedBy: ["db", "01"],
            body: "# API layer\n",
          },
          {
            ref: "ui",
            status: "open",
            blockedBy: ["api", "1"],
            filename: "sub/ui-ticket.md",
            body: "# UI layer\n",
          },
        ],
      });

      assert.equal(batchRes.ticketGraphId, graph.ticketGraphId);
      assert.equal(batchRes.configPath, graph.configPath);
      assert.equal(batchRes.historyRecorded, true);
      assert.equal(batchRes.historyGap, undefined);
      assert.deepStrictEqual(batchRes.refToTicketId, {
        one: "1",
        db: "06",
        api: "05",
        ui: "07",
      });
      assert.deepStrictEqual(
        batchRes.items.map((item) => ({
          ref: item.ref,
          ticketId: item.ticketId,
          fileState: item.fileState,
          historyState: item.historyState,
        })),
        [
          {
            ref: "one",
            ticketId: "1",
            fileState: "written",
            historyState: "recorded",
          },
          {
            ref: "db",
            ticketId: "06",
            fileState: "written",
            historyState: "recorded",
          },
          {
            ref: "api",
            ticketId: "05",
            fileState: "written",
            historyState: "recorded",
          },
          {
            ref: "ui",
            ticketId: "07",
            fileState: "written",
            historyState: "recorded",
          },
        ],
      );

      // Existing ticket 01 stays untouched on disk and retains its identity.
      assert.equal(readFileSync(old01.ticket.filePath, "utf8"), old01Content);
      assert.equal(statSync(old01.ticket.filePath).mtimeMs, old01Mtime);

      // Resolved dependencies on disk use actual IDs, never temp refs.
      assert.deepStrictEqual(
        (await client.showTicket({ ticketId: "1" })).ticket.blockedBy,
        ["06"],
      );
      assert.deepStrictEqual(
        (await client.showTicket({ ticketId: "06" })).ticket.blockedBy,
        ["01"],
      );
      assert.deepStrictEqual(
        (await client.showTicket({ ticketId: "05" })).ticket.blockedBy,
        ["06", "01"],
      );
      const shownUi = await client.showTicket({ ticketId: "07" });
      assert.equal(
        shownUi.ticket.filePath,
        path.join(root, "issues", "sub", "ui-ticket.md"),
      );
      assert.deepStrictEqual(shownUi.ticket.blockedBy, ["05", "1"]);
      assert.equal((await client.checkGraph()).ok, true);

      // History records a single `batch` observation with refToTicketId and snapshots only for new tickets.
      const hist = await client.listHistory({ includeContent: true });
      const batchObs = hist.items[0]!;
      assert.equal(batchObs.operation, "batch");
      assert.equal(batchObs.resultStatus, "succeeded");
      assert.deepStrictEqual(batchObs.details?.refToTicketId, {
        one: "1",
        db: "06",
        api: "05",
        ui: "07",
      });
      assert.equal(batchObs.items.length, 4);
      assert.deepStrictEqual(
        batchObs.items.map((item) => item.ticketId),
        ["1", "06", "05", "07"],
      );
      assert.equal(
        batchObs.items[0]?.content?.includes('blocked_by: ["06"]'),
        true,
      );
      // Existing ticket 01 only has its original create observation.
      const hist01 = await client.listHistory({ ticketId: "01" });
      assert.equal(hist01.items.length, 1);
      assert.equal(hist01.items[0]?.operation, "create");
    });
  });

  void it("rejects invalid batches during zero-side-effect pre-check without writing any files or history", async () => {
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      await client.createTicket({
        id: "01",
        status: "open",
        body: "# Existing 01\n",
      });
      // Existing entangled cycle 10 <-> 11 where 10 also has a dangling ref to 20.
      await client.createTicket({
        id: "10",
        status: "open",
        blockedBy: ["11", "20"],
        body: "# Existing 10\n",
      });
      await client.createTicket({
        id: "11",
        status: "open",
        blockedBy: ["10"],
        body: "# Existing 11\n",
      });

      const issuesDir = path.join(root, "issues");
      const filesBefore = readdirSync(issuesDir).toSorted();
      const historyCountBefore = (await client.listHistory()).items.length;
      const assertNoSideEffects = async () => {
        assert.deepStrictEqual(readdirSync(issuesDir).toSorted(), filesBefore);
        assert.equal(
          (await client.listHistory()).items.length,
          historyCountBefore,
        );
      };

      const expectBatchIssues = async (
        tickets: Parameters<typeof client.batchCreateTickets>[0]["tickets"],
        expectedCodes: readonly string[],
        check?: (
          issues: ReadonlyArray<{
            readonly code: string;
            readonly field?: string;
            readonly ref?: string;
            readonly ticketId?: string;
            readonly cyclePath?: readonly string[];
          }>,
        ) => void,
      ) => {
        await assert.rejects(
          () => client.batchCreateTickets({ tickets }),
          (error: unknown) => {
            if (!isStarTicketsError(error)) {
              return false;
            }
            const issues = Array.isArray(error.details?.issues)
              ? (error.details.issues as ReadonlyArray<{
                  readonly code: string;
                  readonly field?: string;
                  readonly ref?: string;
                  readonly ticketId?: string;
                  readonly cyclePath?: readonly string[];
                }>)
              : [];
            for (const code of expectedCodes) {
              assert.ok(
                issues.some((issue) => issue.code === code) ||
                  error.code === code,
                `Expected code ${code}, got error=${error.code} issues=${JSON.stringify(issues)}`,
              );
            }
            check?.(issues);
            return true;
          },
        );
        await assertNoSideEffects();
      };

      // 1. Empty batch.
      await expectBatchIssues([], ["INVALID_ARGUMENT"]);

      // 2. Duplicate ref, duplicate explicit id, existing id conflict, bad fields, unknown key, filename collision & escape, missing ref, self-dep via ref.
      await expectBatchIssues(
        [
          { ref: "dup", id: "30", status: "open", body: "# A\n" },
          { ref: "dup", id: "30", status: "open", body: "# B\n" },
          { id: "01", status: "", blockedBy: ["missing"], body: "# C\n" },
          {
            ref: "self",
            status: "open",
            blockedBy: ["self"],
            filename: "../escape.md",
            body: "# D\n",
          },
          {
            id: "bad/id",
            status: "open",
            body: "# E\n",
            ...({ blocked_by: [] } as unknown as object),
          },
          {
            id: "31",
            status: "open",
            filename: "01.md",
            body: "# Collides on disk\n",
          },
          {
            id: "32",
            status: "open",
            filename: "same.md",
            body: "# Same 1\n",
          },
          {
            id: "33",
            status: "open",
            filename: "same.md",
            body: "# Same 2\n",
          },
        ],
        [
          "DUPLICATE_TICKET_REF",
          "DUPLICATE_TICKET_ID",
          "TICKET_ID_ALREADY_EXISTS",
          "INVALID_ARGUMENT",
          "MISSING_PREREQUISITE",
          "SELF_DEPENDENCY",
          "TICKET_FILE_EXISTS",
        ],
      );

      // 3. Ref colliding with existing ticket ID, and duplicate resolved blockedBy.
      await expectBatchIssues(
        [
          { ref: "01", id: "40", status: "open", body: "# Shadow existing\n" },
          {
            ref: "target",
            id: "41",
            status: "open",
            blockedBy: ["helper", "42"],
            body: "# Dup resolved\n",
          },
          { ref: "helper", id: "42", status: "open", body: "# Helper\n" },
        ],
        ["DUPLICATE_TICKET_REF", "INVALID_ARGUMENT"],
      );

      // 4. Intra-batch cycle using refs.
      await expectBatchIssues(
        [
          {
            ref: "x",
            id: "50",
            status: "open",
            blockedBy: ["y"],
            body: "# X\n",
          },
          {
            ref: "y",
            id: "51",
            status: "open",
            blockedBy: ["x"],
            body: "# Y\n",
          },
        ],
        ["DEPENDENCY_CYCLE"],
        (issues) => {
          assert.ok(
            issues.some(
              (issue) =>
                issue.code === "DEPENDENCY_CYCLE" &&
                JSON.stringify(issue.cyclePath) ===
                  JSON.stringify(["50", "51", "50"]),
            ),
          );
        },
      );

      // 5. Cross-graph cycle entangled with existing cycle 10 <-> 11 via dangling ref 10 -> 20.
      await expectBatchIssues(
        [
          {
            ref: "bridge",
            id: "20",
            status: "open",
            blockedBy: ["11"],
            body: "# Bridge\n",
          },
        ],
        ["DEPENDENCY_CYCLE"],
        (issues) => {
          assert.ok(
            issues.some(
              (issue) =>
                issue.code === "DEPENDENCY_CYCLE" &&
                JSON.stringify(issue.cyclePath) ===
                  JSON.stringify(["10", "20", "11", "10"]),
            ),
          );
        },
      );

      // 6. Existing unrelated cycle (10 <-> 11) must not block an unrelated valid batch,
      // while a legacy Tickets 2.0 file in ticketsDir must reject before writing anything.
      const legacyPath = path.join(issuesDir, "legacy.md");
      writeFileSync(legacyPath, "---\nstatus: open\n---\n# Legacy\n", "utf8");
      await assert.rejects(
        () =>
          client.batchCreateTickets({
            tickets: [{ id: "60", status: "open", body: "# Clean\n" }],
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "unsupported_format" &&
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
      );
      rmSync(legacyPath);
      await assertNoSideEffects();

      const unrelated = await client.batchCreateTickets({
        tickets: [
          { id: "60", status: "open", blockedBy: ["01"], body: "# Ok\n" },
        ],
      });
      assert.equal(unrelated.items.length, 1);
      assert.equal(unrelated.historyRecorded, true);
    });
  });

  void it("reports partial write failures, keeps written files, registers only written IDs, handles history gaps, and recovers by retrying unfinished items", async () => {
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });

      // Item 0 creates regular file `issues/slot.md`; item 1 targets `issues/slot.md/02.md`
      // so pre-check passes cleanly while item 1 fails deterministically with a real OS filesystem error.
      let caughtDetails: Readonly<Record<string, unknown>> | undefined;
      await assert.rejects(
        () =>
          client.batchCreateTickets({
            tickets: [
              {
                ref: "first",
                status: "open",
                filename: "slot.md",
                body: "# First written\n",
              },
              {
                ref: "second",
                status: "open",
                blockedBy: ["first"],
                filename: "slot.md/02.md",
                body: "# Second blocked by regular file\n",
              },
              {
                ref: "third",
                status: "open",
                blockedBy: ["second"],
                body: "# Third never attempted\n",
              },
            ],
          }),
        (error: unknown) => {
          if (
            !isStarTicketsError(error) ||
            error.category !== "storage_error" ||
            error.code !== "TICKET_STORAGE_ERROR"
          ) {
            return false;
          }
          caughtDetails = error.details;
          return true;
        },
      );

      assert.ok(caughtDetails !== undefined);
      assert.equal(caughtDetails.historyRecorded, true);
      assert.equal(caughtDetails.fileWritten, undefined);
      const refMap = caughtDetails.refToTicketId as Record<string, string>;
      assert.deepStrictEqual(refMap, {
        first: "01",
        second: "02",
        third: "03",
      });
      const partialItems = caughtDetails.items as ReadonlyArray<{
        readonly ref?: string;
        readonly ticketId: string;
        readonly fileState: string;
        readonly historyState: string;
        readonly error?: { readonly code: string; readonly message: string };
      }>;
      assert.deepStrictEqual(
        partialItems.map((item) => ({
          ref: item.ref,
          ticketId: item.ticketId,
          fileState: item.fileState,
          historyState: item.historyState,
          hasError: item.error !== undefined,
        })),
        [
          {
            ref: "first",
            ticketId: "01",
            fileState: "written",
            historyState: "recorded",
            hasError: false,
          },
          {
            ref: "second",
            ticketId: "02",
            fileState: "failed",
            historyState: "recorded",
            hasError: true,
          },
          {
            ref: "third",
            ticketId: "03",
            fileState: "not_attempted",
            historyState: "not_attempted",
            hasError: false,
          },
        ],
      );

      // Written file stays on disk; third file was never created.
      assert.equal(existsSync(path.join(root, "issues", "slot.md")), true);
      assert.equal(existsSync(path.join(root, "issues", "03.md")), false);

      // Local history matches the partial outcome accurately.
      const histAfterPartial = await client.listHistory({
        includeContent: true,
      });
      const partialObs = histAfterPartial.items[0]!;
      assert.equal(partialObs.operation, "batch");
      assert.equal(partialObs.resultStatus, "partial");
      assert.deepStrictEqual(partialObs.details?.refToTicketId, {
        first: "01",
        second: "02",
        third: "03",
      });
      assert.deepStrictEqual(
        partialObs.items.map((item) => ({
          ticketId: item.ticketId,
          fileState: item.fileState,
          historyState: item.historyState,
          hasError: item.error !== undefined,
          hasContent: item.content !== undefined,
        })),
        [
          {
            ticketId: "01",
            fileState: "written",
            historyState: "recorded",
            hasError: false,
            hasContent: true,
          },
          {
            ticketId: "02",
            fileState: "failed",
            historyState: "recorded",
            hasError: true,
            hasContent: false,
          },
          {
            ticketId: "03",
            fileState: "not_attempted",
            historyState: "not_attempted",
            hasError: false,
            hasContent: false,
          },
        ],
      );

      // Only written ID "01" was registered, so retrying the unfinished items with auto IDs starts cleanly at "02"
      // (and retrying with explicit "02"/"03" from refToTicketId also works).
      const retryRes = await client.batchCreateTickets({
        tickets: [
          {
            ref: "second",
            status: "open",
            blockedBy: [refMap.first!],
            body: "# Second retried\n",
          },
          {
            ref: "third",
            status: "open",
            blockedBy: ["second"],
            body: "# Third retried\n",
          },
        ],
      });
      assert.deepStrictEqual(retryRes.refToTicketId, {
        second: "02",
        third: "03",
      });
      assert.equal((await client.checkGraph()).ok, true);

      // History write failure after all files are written keeps files and resolves with historyGap.
      const corruptStateDir = path.join(root, "corrupt-state");
      mkdirSync(corruptStateDir, { recursive: true });
      writeFileSync(
        path.join(corruptStateDir, "tickets.sqlite"),
        "corrupt-db",
        "utf8",
      );
      const corruptClient = createTicketsClient({
        cwd: root,
        stateDir: corruptStateDir,
      });
      const gapBatch = await corruptClient.batchCreateTickets({
        tickets: [
          { ref: "g1", id: "10", status: "open", body: "# Gap 10\n" },
          {
            ref: "g2",
            id: "11",
            status: "open",
            blockedBy: ["g1"],
            body: "# Gap 11\n",
          },
        ],
      });
      assert.equal(gapBatch.historyRecorded, false);
      assert.equal(gapBatch.historyGap?.code, "TICKET_HISTORY_CORRUPT");
      assert.deepStrictEqual(
        gapBatch.items.map((item) => ({
          ticketId: item.ticketId,
          fileState: item.fileState,
          historyState: item.historyState,
          gapCode: item.historyGap?.code,
        })),
        [
          {
            ticketId: "10",
            fileState: "written",
            historyState: "failed",
            gapCode: "TICKET_HISTORY_CORRUPT",
          },
          {
            ticketId: "11",
            fileState: "written",
            historyState: "failed",
            gapCode: "TICKET_HISTORY_CORRUPT",
          },
        ],
      );
      assert.equal(existsSync(path.join(root, "issues", "10.md")), true);
      assert.equal(existsSync(path.join(root, "issues", "11.md")), true);

      // Combined mid-execution write failure + corrupt history reports both truthfully without rollback.
      let comboDetails: Readonly<Record<string, unknown>> | undefined;
      await assert.rejects(
        () =>
          corruptClient.batchCreateTickets({
            tickets: [
              {
                ref: "c1",
                id: "20",
                status: "open",
                filename: "combo.md",
                body: "# Combo 20\n",
              },
              {
                ref: "c2",
                id: "21",
                status: "open",
                filename: "combo.md/21.md",
                body: "# Combo 21\n",
              },
              {
                ref: "c3",
                id: "22",
                status: "open",
                body: "# Combo 22\n",
              },
            ],
          }),
        (error: unknown) => {
          if (!isStarTicketsError(error)) {
            return false;
          }
          comboDetails = error.details;
          return true;
        },
      );
      assert.ok(comboDetails !== undefined);
      assert.equal(comboDetails.historyRecorded, false);
      assert.equal(
        (comboDetails.historyGap as { readonly code?: string } | undefined)
          ?.code,
        "TICKET_HISTORY_CORRUPT",
      );
      const comboItems = comboDetails.items as ReadonlyArray<{
        readonly ticketId: string;
        readonly fileState: string;
        readonly historyState: string;
        readonly error?: unknown;
        readonly historyGap?: { readonly code: string };
      }>;
      assert.deepStrictEqual(
        comboItems.map((item) => ({
          ticketId: item.ticketId,
          fileState: item.fileState,
          historyState: item.historyState,
          hasError: item.error !== undefined,
          gapCode: item.historyGap?.code,
        })),
        [
          {
            ticketId: "20",
            fileState: "written",
            historyState: "failed",
            hasError: false,
            gapCode: "TICKET_HISTORY_CORRUPT",
          },
          {
            ticketId: "21",
            fileState: "failed",
            historyState: "failed",
            hasError: true,
            gapCode: "TICKET_HISTORY_CORRUPT",
          },
          {
            ticketId: "22",
            fileState: "not_attempted",
            historyState: "not_attempted",
            hasError: false,
            gapCode: undefined,
          },
        ],
      );
      assert.equal(existsSync(path.join(root, "issues", "combo.md")), true);
      assert.equal(existsSync(path.join(root, "issues", "22.md")), false);
    });
  });

  void it("reports per-ticket written/failed/not_attempted and error on mid-execution updateTicketStatus failure and recovers cleanly", async () => {
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
      await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      const t0 = await client.createTicket({
        id: "00",
        status: "resolved",
        body: "# 00\n",
      });
      const t1 = await client.createTicket({
        id: "01",
        status: "open",
        body: "# 01\n",
      });
      const t2 = await client.createTicket({
        id: "02",
        status: "open",
        body: "# 02\n",
      });
      const t3 = await client.createTicket({
        id: "03",
        status: "open",
        body: "# 03\n",
      });

      const isRoot = process.getuid?.() === 0;
      const runStatusAsCaller = (): {
        readonly ok: boolean;
        readonly error?: {
          readonly code: string;
          readonly details?: Readonly<Record<string, unknown>>;
        };
      } => {
        const script = [
          `import { createTicketsClient, isStarTicketsError } from ${JSON.stringify(TICKETS_SDK_ENTRY)};`,
          `const client = createTicketsClient({ cwd: ${JSON.stringify(root)}, stateDir: ${JSON.stringify(stateDir)} });`,
          "try {",
          '  await client.updateTicketStatus({ ticketIds: ["00", "01", "02", "03"], status: "resolved" });',
          "  process.stdout.write(JSON.stringify({ ok: true }));",
          "} catch (error) {",
          "  if (isStarTicketsError(error)) {",
          "    process.stdout.write(JSON.stringify({ ok: false, error: { code: error.code, details: error.details } }));",
          "  } else { throw error; }",
          "}",
        ].join("\n");
        const raw = execFileSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            "--input-type=module",
            "-e",
            script,
          ],
          {
            cwd: process.cwd(),
            encoding: "utf8",
            ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
          },
        );
        return JSON.parse(raw) as {
          readonly ok: boolean;
          readonly error?: {
            readonly code: string;
            readonly details?: Readonly<Record<string, unknown>>;
          };
        };
      };

      const issuesDir = path.join(root, "issues");
      const dbPath = path.join(stateDir, "tickets.sqlite");
      const originalMode = statSync(t2.ticket.filePath).mode & 0o777;
      try {
        chmodSync(root, 0o755);
        chmodSync(issuesDir, 0o755);
        chmodSync(stateDir, 0o755);
        chmodSync(t2.ticket.filePath, 0o444);
        if (isRoot) {
          chownSync(t0.ticket.filePath, 65534, 65534);
          chownSync(t1.ticket.filePath, 65534, 65534);
          chownSync(t3.ticket.filePath, 65534, 65534);
          chownSync(stateDir, 65534, 65534);
          chownSync(dbPath, 65534, 65534);
          for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
            if (existsSync(sidecar)) {
              chownSync(sidecar, 65534, 65534);
            }
          }
        }

        const outcome = runStatusAsCaller();
        assert.equal(outcome.ok, false);
        assert.equal(outcome.error?.code, "TICKET_STORAGE_ERROR");
        assert.equal(outcome.error?.details?.historyRecorded, true);
        assert.equal(outcome.error?.details?.fileWritten, undefined);
        const items = outcome.error?.details?.items as ReadonlyArray<{
          readonly ticketId: string;
          readonly beforeStatus: string;
          readonly afterStatus: string;
          readonly fileWritten: boolean;
          readonly fileState: string;
          readonly historyState: string;
          readonly error?: { readonly code: string; readonly message: string };
        }>;
        assert.deepStrictEqual(
          items.map((item) => ({
            ticketId: item.ticketId,
            beforeStatus: item.beforeStatus,
            afterStatus: item.afterStatus,
            fileWritten: item.fileWritten,
            fileState: item.fileState,
            historyState: item.historyState,
            hasError: item.error !== undefined,
          })),
          [
            {
              ticketId: "00",
              beforeStatus: "resolved",
              afterStatus: "resolved",
              fileWritten: false,
              fileState: "unchanged",
              historyState: "recorded",
              hasError: false,
            },
            {
              ticketId: "01",
              beforeStatus: "open",
              afterStatus: "resolved",
              fileWritten: true,
              fileState: "written",
              historyState: "recorded",
              hasError: false,
            },
            {
              ticketId: "02",
              beforeStatus: "open",
              afterStatus: "resolved",
              fileWritten: false,
              fileState: "failed",
              historyState: "recorded",
              hasError: true,
            },
            {
              ticketId: "03",
              beforeStatus: "open",
              afterStatus: "resolved",
              fileWritten: false,
              fileState: "not_attempted",
              historyState: "not_attempted",
              hasError: false,
            },
          ],
        );
      } finally {
        chmodSync(t2.ticket.filePath, originalMode || 0o644);
        if (isRoot) {
          chownSync(t0.ticket.filePath, 0, 0);
          chownSync(t1.ticket.filePath, 0, 0);
          chownSync(t3.ticket.filePath, 0, 0);
          chownSync(stateDir, 0, 0);
          chownSync(dbPath, 0, 0);
        }
      }

      // Verify on-disk states and recorded history observation.
      assert.equal(
        (await client.showTicket({ ticketId: "00" })).ticket.status,
        "resolved",
      );
      assert.equal(
        (await client.showTicket({ ticketId: "01" })).ticket.status,
        "resolved",
      );
      assert.equal(
        (await client.showTicket({ ticketId: "02" })).ticket.status,
        "open",
      );
      assert.equal(
        (await client.showTicket({ ticketId: "03" })).ticket.status,
        "open",
      );
      const latestObs = (await client.listHistory()).items[0]!;
      assert.equal(latestObs.operation, "status");
      assert.equal(latestObs.resultStatus, "partial");
      assert.deepStrictEqual(
        latestObs.items.map((item) => ({
          ticketId: item.ticketId,
          fileState: item.fileState,
          historyState: item.historyState,
          hasError: item.error !== undefined,
        })),
        [
          {
            ticketId: "00",
            fileState: "unchanged",
            historyState: "recorded",
            hasError: false,
          },
          {
            ticketId: "01",
            fileState: "written",
            historyState: "recorded",
            hasError: false,
          },
          {
            ticketId: "02",
            fileState: "failed",
            historyState: "recorded",
            hasError: true,
          },
          {
            ticketId: "03",
            fileState: "not_attempted",
            historyState: "not_attempted",
            hasError: false,
          },
        ],
      );

      // Retry only unfinished items to finish the batch.
      const retry = await client.updateTicketStatus({
        ticketIds: ["02", "03"],
        status: "resolved",
      });
      assert.equal(retry.historyRecorded, true);
      assert.equal(
        (await client.showTicket({ ticketId: "02" })).ticket.status,
        "resolved",
      );
      assert.equal(
        (await client.showTicket({ ticketId: "03" })).ticket.status,
        "resolved",
      );
    });
  });

  void it("preserves separate replica histories for shared ticketGraphId and filters by copyRoot and observedAt", async () => {
    await withTempDir(async (root, stateDir) => {
      const copyA = path.join(root, "copy-a");
      const copyB = path.join(root, "copy-b");
      const copyC = path.join(root, "copy-c");
      const clientA = createTicketsClient({ cwd: copyA, stateDir });
      const init = await clientA.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["resolved"],
      });
      const created = await clientA.createTicket({
        id: "01",
        status: "open",
        body: "# Shared Ticket\n\nInitial version.\n",
      });

      cpSync(copyA, copyB, { recursive: true });
      const configB = JSON.parse(
        readFileSync(path.join(copyB, "star-tickets.json"), "utf8"),
      ) as { readonly ticketGraphId: string };
      assert.equal(configB.ticketGraphId, init.ticketGraphId);

      // Diverge ticket 01 body and status in both copies using Star writes.
      writeFileSync(
        created.ticket.filePath,
        '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Shared Ticket\n\nReplica A body.\n',
        "utf8",
      );
      await clientA.updateTicketStatus({
        ticketIds: ["01"],
        status: "in-progress",
      });

      const clientB = createTicketsClient({ cwd: copyB, stateDir });
      const ticketBPath = path.join(copyB, "issues", "01.md");
      writeFileSync(
        ticketBPath,
        '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Shared Ticket\n\nReplica B body.\n',
        "utf8",
      );
      await clientB.updateTicketStatus({
        ticketIds: ["01"],
        status: "resolved",
      });

      const allHistory = await clientA.listHistory({
        ticketId: "01",
        includeContent: true,
      });
      assert.equal(allHistory.copyRoot, undefined);
      assert.equal(allHistory.items.length, 3);
      assert.deepStrictEqual(
        allHistory.items.map((obs) => ({
          copyRoot: obs.copyRoot,
          configPath: obs.configPath,
          statusAfter: obs.items[0]?.statusAfter,
        })),
        [
          {
            copyRoot: copyB,
            configPath: path.join(copyB, "star-tickets.json"),
            statusAfter: "resolved",
          },
          {
            copyRoot: copyA,
            configPath: path.join(copyA, "star-tickets.json"),
            statusAfter: "in-progress",
          },
          {
            copyRoot: copyA,
            configPath: path.join(copyA, "star-tickets.json"),
            statusAfter: "open",
          },
        ],
      );
      assert.equal(
        allHistory.items[0]?.items[0]?.content?.includes("Replica B body."),
        true,
      );
      assert.equal(
        allHistory.items[1]?.items[0]?.content?.includes("Replica A body."),
        true,
      );

      // Filter by copyRoot (also accepts relative paths resolved against client cwd).
      const replicaA = await clientA.listHistory({
        ticketId: "01",
        copyRoot: ".",
        includeContent: true,
        limit: 1,
      });
      assert.equal(replicaA.copyRoot, copyA);
      assert.equal(replicaA.items.length, 1);
      assert.equal(replicaA.items[0]?.copyRoot, copyA);
      assert.equal(replicaA.items[0]?.items[0]?.statusAfter, "in-progress");
      assert.ok(replicaA.nextCursor !== undefined);

      // Cursor from replica A must be rejected when querying replica B or unfiltered history.
      await assert.rejects(
        () =>
          clientA.listHistory({
            ticketId: "01",
            copyRoot: copyB,
            cursor: replicaA.nextCursor,
          }),
        (error: unknown) =>
          isStarTicketsError(error) && error.code === "INVALID_CURSOR",
      );
      await assert.rejects(
        () =>
          clientA.listHistory({
            ticketId: "01",
            cursor: replicaA.nextCursor,
          }),
        (error: unknown) =>
          isStarTicketsError(error) && error.code === "INVALID_CURSOR",
      );

      const replicaAPage2 = await clientA.listHistory({
        ticketId: "01",
        copyRoot: copyA,
        includeContent: true,
        limit: 1,
        cursor: replicaA.nextCursor,
      });
      assert.equal(replicaAPage2.items.length, 1);
      assert.equal(replicaAPage2.items[0]?.copyRoot, copyA);
      assert.equal(replicaAPage2.items[0]?.items[0]?.statusAfter, "open");
      assert.equal(replicaAPage2.nextCursor, undefined);

      const replicaB = await clientA.listHistory({
        graphId: init.ticketGraphId,
        copyRoot: copyB,
        ticketId: "01",
        includeContent: true,
      });
      assert.equal(replicaB.copyRoot, copyB);
      assert.equal(replicaB.items.length, 1);
      assert.equal(replicaB.items[0]?.copyRoot, copyB);
      assert.equal(
        replicaB.items[0]?.items[0]?.content?.includes("Replica B body."),
        true,
      );

      // Move copyB to copyC; ticketGraphId stays intact and old observations remain queryable.
      renameSync(copyB, copyC);
      const clientC = createTicketsClient({ cwd: copyC, stateDir });
      const afterMove = await clientC.listHistory({
        ticketId: "01",
        copyRoot: copyB,
      });
      assert.equal(afterMove.ticketGraphId, init.ticketGraphId);
      assert.equal(afterMove.items.length, 1);
      assert.equal(afterMove.items[0]?.copyRoot, copyB);

      await assert.rejects(
        () => clientA.listHistory({ copyRoot: "   " }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "invalid_argument" &&
          error.code === "INVALID_ARGUMENT",
      );
    });
  });

  void it("forks a replica into a new ticketGraphId while leaving tickets, original replica, and original history intact", async () => {
    await withTempDir(async (root, stateDir) => {
      const copyA = path.join(root, "copy-a");
      const copyB = path.join(root, "copy-b");
      const clientA = createTicketsClient({ cwd: copyA, stateDir });
      const init = await clientA.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });
      const t1 = await clientA.createTicket({
        id: "01",
        status: "open",
        body: "# First\n\nOriginal body 01.\n",
      });
      const t2 = await clientA.createTicket({
        id: "02",
        status: "open",
        blockedBy: ["01"],
        body: "# Second\n\nDepends on 01.\n",
      });
      const origConfigRaw = readFileSync(init.configPath, "utf8");
      const origT1Raw = readFileSync(t1.ticket.filePath, "utf8");
      const origT2Raw = readFileSync(t2.ticket.filePath, "utf8");
      const origHistoryBefore = await clientA.listHistory({
        graphId: init.ticketGraphId,
        includeContent: true,
      });

      cpSync(copyA, copyB, { recursive: true });
      const clientB = createTicketsClient({ cwd: copyB, stateDir });
      const forked = await clientB.forkGraphId();

      assert.equal(forked.configPath, path.join(copyB, "star-tickets.json"));
      assert.equal(forked.copyRoot, copyB);
      assert.equal(forked.previousTicketGraphId, init.ticketGraphId);
      assert.match(forked.ticketGraphId, /^tg_[0-9a-f]{24}$/u);
      assert.notEqual(forked.ticketGraphId, init.ticketGraphId);
      assert.equal(forked.ticketsDir, "issues");
      assert.deepStrictEqual(forked.completedStatuses, ["done"]);
      assert.equal(forked.historyRecorded, true);
      assert.equal(forked.historyGap, undefined);
      assert.match(forked.observationId ?? "", /^obs_[0-9a-f]{24}$/u);
      assert.equal(forked.factId, forked.observationId);

      // Only ticketGraphId changed in copy B config; tickets and copy A stay byte-for-byte identical.
      assert.deepStrictEqual(
        JSON.parse(readFileSync(forked.configPath, "utf8")),
        {
          format: "star-ticket-graph",
          schemaVersion: 1,
          ticketGraphId: forked.ticketGraphId,
          ticketsDir: "issues",
          completedStatuses: ["done"],
        },
      );
      assert.equal(readFileSync(init.configPath, "utf8"), origConfigRaw);
      assert.equal(
        readFileSync(path.join(copyB, "issues", "01.md"), "utf8"),
        origT1Raw,
      );
      assert.equal(
        readFileSync(path.join(copyB, "issues", "02.md"), "utf8"),
        origT2Raw,
      );

      // New graph records fork_id observation pointing to previousTicketGraphId.
      const forkedHistory = await clientB.listHistory();
      assert.equal(forkedHistory.ticketGraphId, forked.ticketGraphId);
      assert.equal(forkedHistory.items.length, 1);
      assert.equal(forkedHistory.items[0]?.operation, "fork_id");
      assert.equal(forkedHistory.items[0]?.completeness, "partial");
      assert.equal(forkedHistory.items[0]?.resultStatus, "succeeded");
      assert.equal(forkedHistory.items[0]?.observationId, forked.observationId);
      assert.equal(forkedHistory.items[0]?.factId, forked.factId);
      assert.equal(forkedHistory.items[0]?.observedAt, forked.observedAt);
      assert.equal(
        forkedHistory.items[0]?.details?.previousTicketGraphId,
        init.ticketGraphId,
      );
      assert.deepStrictEqual(forkedHistory.items[0]?.items, []);

      // Subsequent writes on copy B go only to the new graph.
      await clientB.updateTicketStatus({ ticketIds: ["01"], status: "done" });
      await clientB.createTicket({ status: "open", body: "# New on fork\n" });
      const forkedHistoryAfter = await clientB.listHistory();
      assert.equal(forkedHistoryAfter.items.length, 3);
      assert.deepStrictEqual(
        forkedHistoryAfter.items.map((obs) => obs.operation),
        ["create", "status", "fork_id"],
      );
      const origHistoryAfter = await clientA.listHistory({
        graphId: init.ticketGraphId,
        includeContent: true,
      });
      assert.deepStrictEqual(origHistoryAfter, origHistoryBefore);

      // Missing and legacy configs fail cleanly without modifying files.
      await assert.rejects(
        () => clientB.forkGraphId({ configPath: "missing.json" }),
        (error: unknown) =>
          isStarTicketsError(error) && error.code === "GRAPH_CONFIG_NOT_FOUND",
      );
      const legacyConfigPath = path.join(root, "legacy.json");
      const legacyRaw = JSON.stringify({
        tickets: "issues",
        completion: { field: "status", values: ["done"] },
      });
      writeFileSync(legacyConfigPath, legacyRaw, "utf8");
      await assert.rejects(
        () => clientA.forkGraphId({ configPath: legacyConfigPath }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
      );
      assert.equal(readFileSync(legacyConfigPath, "utf8"), legacyRaw);

      // History write failure leaves updated config in place and surfaces historyGap.
      const copyC = path.join(root, "copy-c");
      const roStateDir = path.join(root, "ro-state");
      cpSync(copyA, copyC, { recursive: true });
      mkdirSync(roStateDir, { mode: 0o555 });
      const isRoot =
        typeof process.getuid === "function" && process.getuid() === 0;
      chmodSync(root, 0o755);
      chmodSync(copyC, 0o755);
      if (isRoot) {
        chownSync(copyC, 65534, 65534);
        chownSync(path.join(copyC, "star-tickets.json"), 65534, 65534);
      }
      try {
        const script = [
          `import { createTicketsClient } from ${JSON.stringify(TICKETS_SDK_ENTRY)};`,
          `const client = createTicketsClient({ cwd: ${JSON.stringify(copyC)}, stateDir: ${JSON.stringify(roStateDir)} });`,
          "const res = await client.forkGraphId();",
          "process.stdout.write(JSON.stringify(res));",
        ].join("\n");
        const raw = execFileSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            "--input-type=module",
            "-e",
            script,
          ],
          {
            cwd: process.cwd(),
            encoding: "utf8",
            ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
          },
        );
        const res = JSON.parse(raw) as {
          readonly ticketGraphId: string;
          readonly previousTicketGraphId: string;
          readonly historyRecorded: boolean;
          readonly observationId?: string;
          readonly factId?: string;
          readonly historyGap?: { readonly code: string };
        };
        assert.equal(res.previousTicketGraphId, init.ticketGraphId);
        assert.notEqual(res.ticketGraphId, init.ticketGraphId);
        assert.equal(res.historyRecorded, false);
        assert.equal(res.observationId, undefined);
        assert.equal(res.factId, undefined);
        assert.equal(res.historyGap?.code, "TICKET_HISTORY_WRITE_FAILED");
        const updatedC = JSON.parse(
          readFileSync(path.join(copyC, "star-tickets.json"), "utf8"),
        ) as { readonly ticketGraphId: string };
        assert.equal(updatedC.ticketGraphId, res.ticketGraphId);
      } finally {
        chmodSync(roStateDir, 0o755);
        if (isRoot) {
          chownSync(copyC, 0, 0);
          chownSync(path.join(copyC, "star-tickets.json"), 0, 0);
        }
      }
    });
  });

  void it("distinguishes partial writes, complete sync manifests, and incomplete sync gaps without auto-collecting editor edits", async () => {
    await withTempDir(async (root, stateDir) => {
      const copyA = path.join(root, "copy-a");
      const copyB = path.join(root, "copy-b");
      const clientA = createTicketsClient({ cwd: copyA, stateDir });
      const init = await clientA.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });
      const t1 = await clientA.createTicket({
        id: "01",
        status: "open",
        body: "# One\n\nInitial 01.\n",
      });
      const writeObs = (await clientA.listHistory()).items[0]!;
      assert.equal(writeObs.operation, "create");
      assert.equal(writeObs.completeness, "partial");
      assert.equal(writeObs.details?.manifestTicketIds, undefined);

      // Copy replica A to B before editor edits so B retains its own state.
      cpSync(copyA, copyB, { recursive: true });
      const clientB = createTicketsClient({ cwd: copyB, stateDir });
      await clientB.createTicket({
        id: "02",
        status: "open",
        body: "# Two on B\n\nReplica B keeps 02.\n",
      });

      // Editor edits 01 (with custom key + CRLF), adds plain README.md, and adds 02 directly on disk.
      const editorOneRaw =
        '---\r\nid: "01"\r\nstatus: "in-progress"\r\ncustom_note: "keep-me"\r\nblocked_by: []\r\n---\r\n\r\n# One Edited\r\n\r\nEdited in editor.\r\n';
      const editorTwoPath = path.join(copyA, "issues", "02.md");
      const editorTwoRaw =
        '---\nid: "02"\nstatus: "open"\nblocked_by: ["01"]\n---\n\n# Two From Editor\n';
      writeFileSync(t1.ticket.filePath, editorOneRaw, "utf8");
      writeFileSync(
        path.join(copyA, "issues", "README.md"),
        "# Notes\n\nNo frontmatter.\n",
        "utf8",
      );
      writeFileSync(editorTwoPath, editorTwoRaw, "utf8");

      // Pure queries must not auto-collect editor edits.
      const historyCountBeforeSync = (await clientA.listHistory()).items.length;
      await clientA.listTickets();
      await clientA.showTicket({ ticketId: "01" });
      await clientA.checkGraph();
      assert.equal(
        (await clientA.listHistory()).items.length,
        historyCountBeforeSync,
      );

      // Complete explicit sync captures graph config, full manifest, and exact raw content.
      const sync1 = await clientA.syncGraph();
      assert.equal(sync1.ticketGraphId, init.ticketGraphId);
      assert.equal(sync1.copyRoot, copyA);
      assert.equal(sync1.complete, true);
      assert.equal(sync1.completeness, "complete");
      assert.deepStrictEqual(sync1.ticketIds, ["01", "02"]);
      assert.deepStrictEqual(sync1.manifestTicketIds, ["01", "02"]);
      assert.deepStrictEqual(sync1.gaps, []);
      assert.equal(sync1.historyRecorded, true);
      assert.match(sync1.observationId ?? "", /^obs_[0-9a-f]{24}$/u);
      assert.equal(sync1.factId, sync1.observationId);

      const sync1Obs = (
        await clientA.listHistory({ copyRoot: copyA, includeContent: true })
      ).items[0]!;
      assert.equal(sync1Obs.operation, "sync");
      assert.equal(sync1Obs.completeness, "complete");
      assert.equal(sync1Obs.resultStatus, "succeeded");
      assert.equal(sync1Obs.observationId, sync1.observationId);
      assert.equal(sync1Obs.factId, sync1.factId);
      assert.equal(sync1Obs.observedAt, sync1.observedAt);
      assert.deepStrictEqual(sync1Obs.details?.manifestTicketIds, ["01", "02"]);
      assert.deepStrictEqual(sync1Obs.details?.ticketIds, ["01", "02"]);
      assert.deepStrictEqual(
        sync1Obs.items.map((item) => ({
          ticketId: item.ticketId,
          fileState: item.fileState,
          statusBefore: item.statusBefore,
          statusAfter: item.statusAfter,
          blockedByBefore: item.blockedByBefore,
          blockedByAfter: item.blockedByAfter,
          content: item.content,
        })),
        [
          {
            ticketId: "01",
            fileState: "observed",
            statusBefore: undefined,
            statusAfter: "in-progress",
            blockedByBefore: undefined,
            blockedByAfter: [],
            content: editorOneRaw,
          },
          {
            ticketId: "02",
            fileState: "observed",
            statusBefore: undefined,
            statusAfter: "open",
            blockedByBefore: undefined,
            blockedByAfter: ["01"],
            content: editorTwoRaw,
          },
        ],
      );

      // Delete 02 on copy A and run another complete sync; ID 02 stays registered so auto-ID picks 03.
      rmSync(editorTwoPath);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const sync2 = await clientA.syncGraph();
      assert.equal(sync2.complete, true);
      assert.equal(sync2.completeness, "complete");
      assert.notEqual(sync2.observationId, sync1.observationId);
      assert.notEqual(sync2.factId, sync1.factId);
      assert.notEqual(sync2.observedAt, sync1.observedAt);
      assert.deepStrictEqual(sync2.manifestTicketIds, ["01"]);
      assert.deepStrictEqual(sync2.ticketIds, ["01"]);

      const autoCreated = await clientA.createTicket({
        status: "open",
        body: "# Auto Three\n",
      });
      assert.equal(autoCreated.ticket.id, "03");

      // Replica B still sees its own 02 on sync.
      const syncB = await clientB.syncGraph();
      assert.equal(syncB.complete, true);
      assert.deepStrictEqual(syncB.manifestTicketIds, ["01", "02"]);

      // Introduce invalid, legacy, and duplicate files; sync must become incomplete and omit manifestTicketIds.
      const brokenPath = path.join(copyA, "issues", "broken-08.md");
      const legacyPath = path.join(copyA, "issues", "legacy.md");
      const dupAPath = path.join(copyA, "issues", "dup-a.md");
      const dupBPath = path.join(copyA, "issues", "dup-b.md");
      writeFileSync(
        brokenPath,
        '---\nid: "08"\nblocked_by: []\n---\n\n# Missing status\n',
        "utf8",
      );
      writeFileSync(
        legacyPath,
        "---\nstatus: open\nblocked_by: []\n---\n\n# Legacy\n",
        "utf8",
      );
      writeFileSync(
        dupAPath,
        '---\nid: "09"\nstatus: "open"\nblocked_by: []\n---\n\n# Dup A\n',
        "utf8",
      );
      writeFileSync(
        dupBPath,
        '---\nid: "09"\nstatus: "done"\nblocked_by: []\n---\n\n# Dup B\n',
        "utf8",
      );

      const syncIncomplete = await clientA.syncGraph();
      assert.equal(syncIncomplete.complete, false);
      assert.equal(syncIncomplete.completeness, "incomplete");
      assert.equal(syncIncomplete.manifestTicketIds, undefined);
      assert.deepStrictEqual(syncIncomplete.ticketIds, ["01", "03", "09"]);
      assert.equal(
        syncIncomplete.gaps.some(
          (gap) =>
            gap.code === "TICKET_FILE_INVALID" &&
            gap.filePath === brokenPath &&
            gap.ticketId === "08",
        ),
        true,
      );
      assert.equal(
        syncIncomplete.gaps.some(
          (gap) =>
            gap.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT" &&
            gap.filePath === legacyPath,
        ),
        true,
      );
      assert.equal(
        syncIncomplete.gaps.some(
          (gap) => gap.code === "DUPLICATE_TICKET_ID" && gap.ticketId === "09",
        ),
        true,
      );

      const incompleteObs = (
        await clientA.listHistory({ copyRoot: copyA, includeContent: true })
      ).items[0]!;
      assert.equal(incompleteObs.operation, "sync");
      assert.equal(incompleteObs.completeness, "incomplete");
      assert.equal(incompleteObs.resultStatus, "partial");
      assert.equal(incompleteObs.details?.manifestTicketIds, undefined);
      assert.equal(incompleteObs.gaps?.length, 3);
      assert.equal(
        incompleteObs.items.some((item) => item.ticketId === "01"),
        true,
      );
      assert.equal(
        incompleteObs.items.filter((item) => item.ticketId === "09").length,
        2,
      );

      // Missing ticketsDir records a failed incomplete sync without claiming an empty manifest.
      const copyEmpty = path.join(root, "copy-empty");
      const clientEmpty = createTicketsClient({ cwd: copyEmpty, stateDir });
      await clientEmpty.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });
      const emptyComplete = await clientEmpty.syncGraph();
      assert.equal(emptyComplete.complete, true);
      assert.deepStrictEqual(emptyComplete.manifestTicketIds, []);
      rmSync(path.join(copyEmpty, "issues"), { recursive: true, force: true });
      const missingDirSync = await clientEmpty.syncGraph();
      assert.equal(missingDirSync.complete, false);
      assert.equal(missingDirSync.completeness, "incomplete");
      assert.equal(missingDirSync.manifestTicketIds, undefined);
      assert.equal(missingDirSync.gaps[0]?.code, "TICKET_STORAGE_ERROR");
      const missingDirObs = (await clientEmpty.listHistory()).items[0]!;
      assert.equal(missingDirObs.resultStatus, "failed");

      // Real EACCES unreadable file and subdirectory (uid 65534) + read-only history store decoupling.
      const copyPerm = path.join(root, "copy-perm");
      const roStateDir = path.join(root, "ro-state");
      const clientPerm = createTicketsClient({ cwd: copyPerm, stateDir });
      await clientPerm.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });
      await clientPerm.createTicket({
        id: "01",
        status: "open",
        body: "# Readable\n",
      });
      const unreadableFile = path.join(copyPerm, "issues", "02.md");
      const unreadableDir = path.join(copyPerm, "issues", "secret");
      writeFileSync(
        unreadableFile,
        '---\nid: "02"\nstatus: "open"\n---\n\n# Secret\n',
        "utf8",
      );
      mkdirSync(unreadableDir, { recursive: true });
      writeFileSync(
        path.join(unreadableDir, "03.md"),
        '---\nid: "03"\nstatus: "open"\n---\n\n# Nested\n',
        "utf8",
      );
      mkdirSync(roStateDir, { mode: 0o555 });
      const isRoot =
        typeof process.getuid === "function" && process.getuid() === 0;
      chmodSync(root, 0o755);
      chmodSync(copyPerm, 0o755);
      chmodSync(path.join(copyPerm, "issues"), 0o755);
      chmodSync(unreadableFile, 0o000);
      chmodSync(unreadableDir, 0o000);
      if (isRoot) {
        chmodSync(stateDir, 0o755);
        const dbPath = path.join(stateDir, "tickets.sqlite");
        chownSync(stateDir, 65534, 65534);
        if (existsSync(dbPath)) {
          chownSync(dbPath, 65534, 65534);
        }
        for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
          if (existsSync(sidecar)) {
            chownSync(sidecar, 65534, 65534);
          }
        }
      }
      try {
        const permScript = [
          `import { createTicketsClient } from ${JSON.stringify(TICKETS_SDK_ENTRY)};`,
          `const client = createTicketsClient({ cwd: ${JSON.stringify(copyPerm)}, stateDir: ${JSON.stringify(stateDir)} });`,
          "const res = await client.syncGraph();",
          "process.stdout.write(JSON.stringify(res));",
        ].join("\n");
        const permRaw = execFileSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            "--input-type=module",
            "-e",
            permScript,
          ],
          {
            cwd: process.cwd(),
            encoding: "utf8",
            ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
          },
        );
        const permRes = JSON.parse(permRaw) as {
          readonly complete: boolean;
          readonly completeness: string;
          readonly ticketIds: readonly string[];
          readonly manifestTicketIds?: readonly string[];
          readonly historyRecorded: boolean;
          readonly gaps: ReadonlyArray<{
            readonly code: string;
            readonly filePath?: string;
          }>;
        };
        assert.equal(permRes.complete, false);
        assert.equal(permRes.completeness, "incomplete");
        assert.equal(permRes.manifestTicketIds, undefined);
        assert.deepStrictEqual(permRes.ticketIds, ["01"]);
        assert.equal(permRes.historyRecorded, true);
        assert.equal(
          permRes.gaps.some(
            (gap) =>
              gap.code === "TICKET_STORAGE_ERROR" &&
              gap.filePath === unreadableFile,
          ),
          true,
        );
        assert.equal(
          permRes.gaps.some(
            (gap) =>
              gap.code === "TICKET_STORAGE_ERROR" &&
              gap.filePath === unreadableDir,
          ),
          true,
        );

        const roScript = [
          `import { createTicketsClient } from ${JSON.stringify(TICKETS_SDK_ENTRY)};`,
          `const client = createTicketsClient({ cwd: ${JSON.stringify(copyEmpty)}, stateDir: ${JSON.stringify(roStateDir)} });`,
          "const res = await client.syncGraph();",
          "process.stdout.write(JSON.stringify(res));",
        ].join("\n");
        const roRaw = execFileSync(
          process.execPath,
          [
            "--disable-warning=ExperimentalWarning",
            "--conditions=source",
            "--input-type=module",
            "-e",
            roScript,
          ],
          {
            cwd: process.cwd(),
            encoding: "utf8",
            ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
          },
        );
        const roRes = JSON.parse(roRaw) as {
          readonly historyRecorded: boolean;
          readonly observationId?: string;
          readonly factId?: string;
          readonly historyGap?: { readonly code: string };
        };
        assert.equal(roRes.historyRecorded, false);
        assert.equal(roRes.observationId, undefined);
        assert.equal(roRes.factId, undefined);
        assert.equal(roRes.historyGap?.code, "TICKET_HISTORY_WRITE_FAILED");
      } finally {
        chmodSync(unreadableFile, 0o644);
        chmodSync(unreadableDir, 0o755);
        chmodSync(roStateDir, 0o755);
        if (isRoot) {
          const dbPath = path.join(stateDir, "tickets.sqlite");
          chownSync(stateDir, 0, 0);
          if (existsSync(dbPath)) {
            chownSync(dbPath, 0, 0);
          }
          for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
            if (existsSync(sidecar)) {
              chownSync(sidecar, 0, 0);
            }
          }
        }
      }
    });
  });

  void it("supports reverse turnId history lookup, records resolved write origins without polluting project files, and denies unauthorized managed turn lookups", async () => {
    await withTempDir(async (root, stateDir) => {
      const emptyCwd = path.join(root, "empty");
      const graphADir = path.join(root, "graph-a");
      const graphBDir = path.join(root, "graph-b");
      mkdirSync(emptyCwd, { recursive: true });
      mkdirSync(graphADir, { recursive: true });
      mkdirSync(graphBDir, { recursive: true });

      const cleanEnv: Record<string, string | undefined> = {};
      for (const [key, value] of Object.entries(process.env)) {
        if (
          !key.startsWith("STAR_MANAGED") &&
          key !== "CODEX_THREAD_ID" &&
          key !== "OPENCODE_SESSION_ID" &&
          key !== "MCODE_SESSION_ID" &&
          key !== "AGY_SESSION_ID"
        ) {
          cleanEnv[key] = value;
        }
      }
      const uninitClient = createTicketsClient({
        cwd: emptyCwd,
        stateDir,
        env: cleanEnv,
      });
      const missingTurnPage = await uninitClient.listHistory({
        turnId: "trn_missing",
      });
      assert.equal(missingTurnPage.turnId, "trn_missing");
      assert.equal(missingTurnPage.ticketGraphId, undefined);
      assert.deepStrictEqual(missingTurnPage.items, []);
      assert.equal(existsSync(path.join(stateDir, "tickets.sqlite")), false);

      // Managed callers without verifiable nested dispatch credentials are rejected before touching DB or config.
      const bareManagedClient = createTicketsClient({
        cwd: emptyCwd,
        stateDir,
        env: { ...process.env, STAR_MANAGED: "1" },
      });
      await assert.rejects(
        () => bareManagedClient.listHistory({ turnId: "trn_alpha" }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "managed_forbidden" &&
          error.code === "MANAGED_RECURSION_FORBIDDEN",
      );
      assert.equal(existsSync(path.join(stateDir, "tickets.sqlite")), false);

      // Spin up a minimal Unix socket simulating the daemon's read-only origin & auth endpoints.
      const socketPath = path.join(stateDir, "mock-daemon.sock");
      writeFileSync(
        path.join(stateDir, "daemon.endpoint"),
        `${socketPath}\n`,
        "utf8",
      );
      let currentOrigin:
        | { readonly resolved: false }
        | {
            readonly resolved: true;
            readonly origin: {
              readonly sessionId: string;
              readonly turnId?: string;
              readonly archiveMode: "local_only" | "hub";
              readonly archiveHubUrl?: string;
            };
          } = { resolved: false };
      let authorizeStatus = 403;
      const seenRequests: Array<{
        readonly method: string;
        readonly url: string;
        readonly body: string;
        readonly headers: http.IncomingHttpHeaders;
      }> = [];

      const server = http.createServer((req, res) => {
        let body = "";
        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => {
          seenRequests.push({
            method: req.method ?? "",
            url: req.url ?? "",
            body,
            headers: req.headers,
          });
          if (req.url === "/v1/managed/resolve-write-origin") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify(currentOrigin));
            return;
          }
          if (req.url === "/v1/sessions?allRepos=true&limit=1") {
            res.writeHead(authorizeStatus, {
              "content-type": "application/json",
            });
            res.end(
              authorizeStatus === 200
                ? JSON.stringify({ items: [] })
                : JSON.stringify({
                    code: "MANAGED_RECURSION_FORBIDDEN",
                    message: "forbidden",
                  }),
            );
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      await new Promise<void>((resolve) => {
        server.listen(socketPath, resolve);
      });

      try {
        const plainA = createTicketsClient({
          cwd: graphADir,
          stateDir,
          env: cleanEnv,
        });
        const plainB = createTicketsClient({
          cwd: graphBDir,
          stateDir,
          env: cleanEnv,
        });
        const graphA = await plainA.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        const graphB = await plainB.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["done"],
        });

        // Hand-write ticket markdown files directly instead of calling createTicket.
        const graphAIssuesDir = path.join(graphADir, "issues");
        const graphBIssuesDir = path.join(graphBDir, "issues");
        mkdirSync(graphAIssuesDir, { recursive: true });
        mkdirSync(graphBIssuesDir, { recursive: true });
        const ticket04Path = path.join(graphAIssuesDir, "04.md");
        const ticket07Path = path.join(graphAIssuesDir, "07.md");
        const graphB01Path = path.join(graphBIssuesDir, "01.md");
        writeFileSync(
          ticket04Path,
          '---\nid: "04"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 04\n',
          "utf8",
        );
        writeFileSync(
          ticket07Path,
          '---\nid: "07"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 07 v1\n',
          "utf8",
        );
        writeFileSync(
          graphB01Path,
          '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Graph B 01\n',
          "utf8",
        );
        const initialSyncA = await plainA.syncGraph();
        assert.equal(initialSyncA.historyRecorded, true);

        const managedEnv = {
          STAR_MANAGED: "1",
          STAR_MANAGED_STATE_DIR: stateDir,
          STAR_MANAGED_WORKER_TOKEN: "wtok_test",
        };
        const managedA = createTicketsClient({
          cwd: graphADir,
          stateDir,
          env: managedEnv,
        });
        const managedB = createTicketsClient({
          cwd: graphBDir,
          stateDir,
          env: managedEnv,
        });

        currentOrigin = {
          resolved: true,
          origin: {
            sessionId: "ses_alpha",
            turnId: "trn_alpha",
            archiveMode: "hub",
            archiveHubUrl: "https://hub.example.invalid",
          },
        };
        await managedA.updateTicketStatus({
          ticketIds: ["07"],
          status: "in_progress",
        });
        await managedB.updateTicketStatus({
          ticketIds: ["01"],
          status: "in_progress",
        });

        // Origin probe must send only managed headers and an empty JSON body without sessionId.
        const originReq = seenRequests.find(
          (entry) => entry.url === "/v1/managed/resolve-write-origin",
        );
        assert.ok(originReq);
        assert.equal(originReq.method, "POST");
        assert.equal(originReq.body, "{}");
        assert.equal(originReq.headers["x-star-managed-caller"], "1");
        assert.equal(
          originReq.headers["x-star-managed-worker-token"],
          "wtok_test",
        );

        // Session-only origin (no active turn) leaves originTurnId omitted.
        currentOrigin = {
          resolved: true,
          origin: {
            sessionId: "ses_idle",
            archiveMode: "local_only",
          },
        };
        await managedA.updateTicketStatus({
          ticketIds: ["04"],
          status: "in_progress",
        });

        // Unresolved origin leaves all origin fields omitted.
        currentOrigin = { resolved: false };
        await managedA.updateTicketStatus({
          ticketIds: ["07"],
          status: "review",
        });

        // Pure read queries never produce origin probes or new history.
        const reqCountBeforeReads = seenRequests.length;
        const listedA = await managedA.listTickets();
        const listed07 = listedA.items.find((item) => item.id === "07");
        assert.ok(listed07 !== undefined);
        assert.match(readFileSync(listed07.filePath, "utf8"), /Ticket 07 v1/u);
        await managedA.checkGraph();
        assert.equal(seenRequests.length, reqCountBeforeReads);

        // Project files must contain zero origin fields or turn/session IDs.
        for (const filePath of [
          graphA.configPath,
          ticket07Path,
          ticket04Path,
        ]) {
          const text = readFileSync(filePath, "utf8");
          assert.equal(text.includes("origin"), false);
          assert.equal(text.includes("ses_alpha"), false);
          assert.equal(text.includes("trn_alpha"), false);
        }

        // Reverse lookup across all graphs works without configPath/graphId.
        const byTurnAll = await uninitClient.listHistory({
          turnId: "trn_alpha",
          includeContent: true,
          limit: 1,
        });
        assert.equal(byTurnAll.turnId, "trn_alpha");
        assert.equal(byTurnAll.ticketGraphId, undefined);
        assert.equal(byTurnAll.items.length, 1);
        assert.ok(byTurnAll.nextCursor);
        const byTurnPage2 = await uninitClient.listHistory({
          turnId: "trn_alpha",
          includeContent: true,
          limit: 1,
          cursor: byTurnAll.nextCursor,
        });
        assert.equal(byTurnPage2.items.length, 1);
        assert.equal(byTurnPage2.nextCursor, undefined);

        const obsA07 = [...byTurnAll.items, ...byTurnPage2.items].find(
          (obs) => obs.ticketGraphId === graphA.ticketGraphId,
        )!;
        assert.equal(obsA07.originSessionId, "ses_alpha");
        assert.equal(obsA07.originTurnId, "trn_alpha");
        assert.equal(obsA07.originArchiveMode, "hub");
        assert.equal(obsA07.originArchiveHubUrl, "https://hub.example.invalid");
        assert.equal(obsA07.items[0]?.ticketId, "07");
        assert.match(obsA07.items[0]?.content ?? "", /Ticket 07 v1/u);

        // Combine turnId with graphId, reject mismatched cursor.
        const byTurnAndGraph = await uninitClient.listHistory({
          graphId: graphB.ticketGraphId,
          turnId: "trn_alpha",
        });
        assert.equal(byTurnAndGraph.items.length, 1);
        assert.equal(byTurnAndGraph.ticketGraphId, graphB.ticketGraphId);
        await assert.rejects(
          () =>
            uninitClient.listHistory({
              graphId: graphB.ticketGraphId,
              turnId: "trn_alpha",
              cursor: byTurnAll.nextCursor,
            }),
          (error: unknown) =>
            isStarTicketsError(error) && error.code === "INVALID_CURSOR",
        );

        // Forward lookup shows omitted fields for unmanaged sync, resolved:false, and no-turn writes.
        const hist04 = await plainA.listHistory({ ticketId: "04" });
        assert.equal(hist04.items[0]?.originSessionId, "ses_idle");
        assert.equal(hist04.items[0]?.originTurnId, undefined);
        assert.equal(hist04.items[0]?.originArchiveMode, "local_only");
        assert.equal(hist04.items[1]?.operation, "sync");
        assert.equal(hist04.items[1]?.originSessionId, undefined);
        assert.equal(hist04.items[1]?.originTurnId, undefined);

        const hist07 = await plainA.listHistory({ ticketId: "07" });
        assert.equal(hist07.items[0]?.originSessionId, undefined);
        assert.equal(hist07.items[0]?.originTurnId, undefined);
        assert.equal(hist07.items[1]?.originTurnId, "trn_alpha");
        assert.equal(hist07.items[2]?.operation, "sync");
        assert.equal(hist07.items[2]?.originTurnId, undefined);

        // Managed caller with credentials is still denied when daemon returns 403, allowed when 200.
        const credManagedClient = createTicketsClient({
          cwd: emptyCwd,
          stateDir,
          env: {
            STAR_MANAGED: "1",
            STAR_MANAGED_STATE_DIR: stateDir,
            STAR_MANAGED_CALLER_TOKEN: "ctok_test",
          },
        });
        authorizeStatus = 403;
        await assert.rejects(
          () => credManagedClient.listHistory({ turnId: "trn_alpha" }),
          (error: unknown) =>
            isStarTicketsError(error) &&
            error.category === "managed_forbidden" &&
            error.code === "MANAGED_RECURSION_FORBIDDEN",
        );
        authorizeStatus = 200;
        const allowedByAuth = await credManagedClient.listHistory({
          turnId: "trn_alpha",
        });
        assert.equal(allowedByAuth.items.length, 2);

        // Combine configPath + graphId + turnId still rejects mutually exclusive configPath & graphId.
        await assert.rejects(
          () =>
            uninitClient.listHistory({
              configPath: graphA.configPath,
              graphId: graphA.ticketGraphId,
              turnId: "trn_alpha",
            }),
          (error: unknown) =>
            isStarTicketsError(error) && error.code === "INVALID_ARGUMENT",
        );
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    });
  });

  void it("rejects self-dependency in createTicket and allows backfilling missing prerequisites despite unrelated broken or duplicate tickets", async () => {
    await withTempDir(async (root, stateDir) => {
      const client = createTicketsClient({ cwd: root, stateDir });
      const graph = await client.initGraph({
        ticketsDir: "issues",
        completedStatuses: ["done"],
      });
      const issuesDir = path.join(root, "issues");

      // Self-dependency on explicit ID must reject before writing.
      await assert.rejects(
        () =>
          client.createTicket({
            id: "01",
            status: "open",
            blockedBy: ["01"],
            body: "# Self\n",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.category === "state_conflict" &&
          error.code === "SELF_DEPENDENCY",
      );
      assert.equal(existsSync(path.join(issuesDir, "01.md")), false);

      // Seed valid ticket 02 referencing missing prerequisite 01, plus unrelated corrupt and duplicate tickets.
      const t02 = await client.createTicket({
        id: "02",
        status: "open",
        blockedBy: ["01"],
        body: "# Blocked\n",
      });
      assert.equal(t02.ticket.id, "02");
      writeFileSync(
        path.join(issuesDir, "corrupt.md"),
        "---\nid: bad-corrupt\nstatus: \n---\n# Broken\n",
        "utf8",
      );
      writeFileSync(
        path.join(issuesDir, "dup-a.md"),
        "---\nid: 99\nstatus: open\n---\n# Dup A\n",
        "utf8",
      );
      writeFileSync(
        path.join(issuesDir, "dup-b.md"),
        "---\nid: 99\nstatus: open\n---\n# Dup B\n",
        "utf8",
      );

      // createTicket can still backfill missing prerequisite 01.
      const backfilled01 = await client.createTicket({
        id: "01",
        status: "done",
        body: "# Prereq\n",
      });
      assert.equal(backfilled01.ticket.id, "01");

      // createTicket still rejects colliding with existing or duplicate ticket IDs.
      await assert.rejects(
        () =>
          client.createTicket({
            id: "01",
            status: "open",
            body: "# Dup 01\n",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "TICKET_ID_ALREADY_EXISTS",
      );
      await assert.rejects(
        () =>
          client.createTicket({
            id: "99",
            status: "open",
            body: "# Dup 99\n",
          }),
        (error: unknown) =>
          isStarTicketsError(error) && error.code === "DUPLICATE_TICKET_ID",
      );
      // Corrupt file with readable id `bad-corrupt` still reserves that ID against collision.
      await assert.rejects(
        () =>
          client.createTicket({
            id: "bad-corrupt",
            status: "open",
            body: "# Collide corrupt\n",
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "TICKET_ID_ALREADY_EXISTS",
      );

      // batchCreateTickets can also backfill missing prerequisite 03 despite unrelated corrupt/duplicate files.
      const batchBackfill = await client.batchCreateTickets({
        tickets: [
          { id: "03", status: "open", blockedBy: ["01"], body: "# Batch 03\n" },
        ],
      });
      assert.equal(batchBackfill.items.length, 1);
      assert.equal(batchBackfill.items[0]?.ticketId, "03");

      // batchCreateTickets still rejects colliding ID and ambiguous prerequisite references.
      await assert.rejects(
        () =>
          client.batchCreateTickets({
            tickets: [{ id: "99", status: "open", body: "# Collide 99\n" }],
          }),
        (error: unknown) =>
          isStarTicketsError(error) &&
          error.code === "TICKET_ID_ALREADY_EXISTS",
      );
      await assert.rejects(
        () =>
          client.batchCreateTickets({
            tickets: [
              {
                id: "04",
                status: "open",
                blockedBy: ["99"],
                body: "# Ambiguous dep\n",
              },
            ],
          }),
        (error: unknown) =>
          isStarTicketsError(error) && error.code === "DUPLICATE_TICKET_ID",
      );

      // Graph check still reports all remaining unrelated issues accurately.
      const checkRes = await client.checkGraph({
        configPath: graph.configPath,
      });
      assert.equal(checkRes.ok, false);
      assert.ok(checkRes.issues.some((i) => i.code === "DUPLICATE_TICKET_ID"));
      assert.ok(checkRes.issues.some((i) => i.code === "TICKET_FILE_INVALID"));
    });
  });

  void it("records local write origin only for actual written items and filters turnId history to written entries", async () => {
    await withTempDir(async (root, stateDir) => {
      const projectDir = path.join(root, "origin-filter-project");
      mkdirSync(path.join(projectDir, "issues"), { recursive: true });

      const socketPath = path.join(stateDir, "mock-daemon.sock");
      writeFileSync(
        path.join(stateDir, "daemon.endpoint"),
        `${socketPath}\n`,
        "utf8",
      );
      const server = http.createServer((req, res) => {
        if (req.url === "/v1/managed/resolve-write-origin") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              resolved: true,
              origin: {
                sessionId: "ses_writer",
                turnId: "trn_writer",
                archiveMode: "local_only",
              },
            }),
          );
          return;
        }
        if (req.url === "/v1/sessions?allRepos=true&limit=1") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((resolve) => {
        server.listen(socketPath, resolve);
      });

      try {
        const managed = createTicketsClient({
          cwd: projectDir,
          stateDir,
          env: {
            STAR_MANAGED: "1",
            STAR_MANAGED_STATE_DIR: stateDir,
            STAR_MANAGED_WORKER_TOKEN: "wtok_writer",
          },
        });
        writeFileSync(
          path.join(projectDir, "issues", "01.md"),
          '---\nid: "01"\nstatus: "in_progress"\nblocked_by: []\n---\n\n# Ticket 01\n',
          "utf8",
        );
        writeFileSync(
          path.join(projectDir, "issues", "02.md"),
          '---\nid: "02"\nstatus: "open"\nblocked_by: ["01"]\n---\n\n# Ticket 02\n',
          "utf8",
        );

        await managed.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        await managed.syncGraph();
        await managed.updateTicketStatus({
          ticketIds: ["01"],
          status: "in_progress",
        });
        await managed.updateTicketDeps({
          ticketId: "01",
          blockedBy: [],
        });

        const mixed = await managed.updateTicketStatus({
          ticketIds: ["01", "02"],
          status: "in_progress",
        });
        assert.deepStrictEqual(
          mixed.items.map((item) => ({
            ticketId: item.ticketId,
            fileState: item.fileState,
          })),
          [
            { ticketId: "01", fileState: "unchanged" },
            { ticketId: "02", fileState: "written" },
          ],
        );

        const reader = createTicketsClient({
          cwd: projectDir,
          stateDir,
          env: {},
        });
        // Non-write operations (init, sync) and no-op status/deps must leave origin unset.
        const allObs = await reader.listHistory({ limit: 50 });
        for (const obs of allObs.items) {
          if (
            obs.operation === "init" ||
            obs.operation === "sync" ||
            obs.operation === "deps" ||
            (obs.operation === "status" && obs.items.length === 1)
          ) {
            assert.equal(
              obs.originSessionId,
              undefined,
              `Expected no originSessionId on ${obs.operation}`,
            );
            assert.equal(
              obs.originTurnId,
              undefined,
              `Expected no originTurnId on ${obs.operation}`,
            );
          }
        }

        // Reverse lookup by turnId returns only the mixed status observation and only written item 02.
        const byTurn = await reader.listHistory({ turnId: "trn_writer" });
        assert.equal(byTurn.items.length, 1);
        assert.equal(byTurn.items[0]?.operation, "status");
        assert.equal(byTurn.items[0]?.originSessionId, "ses_writer");
        assert.equal(byTurn.items[0]?.originTurnId, "trn_writer");
        assert.deepStrictEqual(
          byTurn.items[0]?.items.map((item) => ({
            ticketId: item.ticketId,
            fileState: item.fileState,
          })),
          [{ ticketId: "02", fileState: "written" }],
        );

        // Filtering by both turnId and an unchanged ticket in the same observation yields empty.
        const byTurnUnchanged = await reader.listHistory({
          turnId: "trn_writer",
          ticketId: "01",
        });
        assert.deepStrictEqual(byTurnUnchanged.items, []);

        // Filtering by both turnId and the written ticket yields that observation and item.
        const byTurnWritten = await reader.listHistory({
          turnId: "trn_writer",
          ticketId: "02",
        });
        assert.equal(byTurnWritten.items.length, 1);
        assert.deepStrictEqual(
          byTurnWritten.items[0]?.items.map((item) => item.ticketId),
          ["02"],
        );
      } finally {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      }
    });
  });

  void it("completes standalone handwritten Markdown workflow without node config, daemon, harness, or Hub", async () => {
    const trapHits: string[] = [];
    const trapServer = http.createServer((req, res) => {
      trapHits.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
      res.writeHead(200);
      res.end("must-not-be-fetched");
    });
    await new Promise<void>((resolve) => {
      trapServer.listen(0, "127.0.0.1", resolve);
    });
    const addr = trapServer.address();
    assert.ok(addr !== null && typeof addr !== "string");
    const trapUrl = `http://127.0.0.1:${String(addr.port)}/referenced-spec`;

    try {
      await withTempDir(async (root, stateDir) => {
        const projectDir = path.join(root, "handwritten-project");
        const issuesDir = path.join(projectDir, "issues");
        mkdirSync(path.join(issuesDir, "area"), { recursive: true });
        const missingLocalRef = path.join(root, "missing-dir", "spec.md");

        const client = createTicketsClient({ cwd: projectDir, stateDir });
        await client.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });

        // Write leading-zero `01`, unpadded `1`, and renamed `02` with unknown fields, CRLF, and verbatim links.
        const file01 = path.join(issuesDir, "01.md");
        const file1 = path.join(issuesDir, "1.md");
        const file02 = path.join(issuesDir, "area", "renamed-two.md");
        const raw01 = [
          "---",
          'id: "01"',
          'status: "open"',
          "owner: author-a",
          "blocked_by: []",
          "---",
          "",
          "# Zero-padded 01",
          "",
          `Local ref: ${missingLocalRef}`,
          `HTTP ref: ${trapUrl}`,
          "",
        ].join("\r\n");
        const raw1 = [
          "---",
          'id: "1"',
          'status: "open"',
          "blocked_by:",
          '  - "01"',
          "---",
          "",
          "# Unpadded 1",
          "",
          "Distinct from 01.",
          "",
        ].join("\n");
        const raw02 = [
          "---",
          'id: "02"',
          'status: "open"',
          "custom_meta: keep-me",
          'blocked_by: ["01", "1"]',
          "---",
          "",
          "# Renamed Two",
          "",
          "Direct prereqs: 01 and 1.",
          "",
        ].join("\n");
        writeFileSync(file01, raw01, "utf8");
        writeFileSync(file1, raw1, "utf8");
        writeFileSync(file02, raw02, "utf8");

        // Snapshot before pure reads/checks.
        const beforeHistoryCount = (await client.listHistory()).items.length;
        const mtimesBefore = new Map<string, number>(
          [file01, file1, file02].map((p) => [p, statSync(p).mtimeMs]),
        );

        const cleanCheck = await client.checkGraph();
        assert.equal(cleanCheck.ok, true);
        assert.equal(cleanCheck.ticketCount, 3);

        const listedAll = await client.listTickets();
        assert.deepStrictEqual(
          listedAll.items.map((item) => item.id),
          ["01", "02", "1"],
        );
        const unblocked = await client.listTickets({ filter: "unblocked" });
        assert.deepStrictEqual(
          unblocked.items.map((item) => item.id),
          ["01"],
        );
        const blocked = await client.listTickets({ filter: "blocked" });
        assert.deepStrictEqual(
          blocked.items.map((item) => item.id),
          ["02", "1"],
        );

        // Open raw text using filePath returned by listTickets; verify links untouched and never fetched.
        const entry01 = listedAll.items.find((item) => item.id === "01")!;
        assert.equal(entry01.filePath, file01);
        assert.equal(readFileSync(entry01.filePath, "utf8"), raw01);
        assert.equal(
          (await client.listHistory()).items.length,
          beforeHistoryCount,
        );
        for (const [p, mtime] of mtimesBefore) {
          assert.equal(statSync(p).mtimeMs, mtime);
        }
        assert.deepStrictEqual(trapHits, []);

        // Advance ticket 02 despite unfinished direct prerequisites, then complete 01 and reopen it.
        await client.updateTicketStatus({
          ticketIds: ["02"],
          status: "in_progress",
        });
        await client.updateTicketStatus({
          ticketIds: ["01"],
          status: "resolved",
        });
        assert.deepStrictEqual(
          (await client.listTickets({ filter: "unblocked" })).items.map(
            (item) => item.id,
          ),
          ["1"],
        );
        await client.updateTicketStatus({
          ticketIds: ["01"],
          status: "open",
        });
        assert.deepStrictEqual(
          (await client.listTickets({ filter: "unblocked" })).items.map(
            (item) => item.id,
          ),
          ["01"],
        );
        // Unrelated frontmatter, CRLF, and body remain intact.
        assert.equal(readFileSync(file01, "utf8"), raw01);

        // Explicit sync captures current raw files verbatim.
        const synced = await client.syncGraph();
        assert.equal(synced.complete, true);
        assert.deepStrictEqual(synced.manifestTicketIds, ["01", "02", "1"]);
        const hist02 = await client.listHistory({
          ticketId: "02",
          includeContent: true,
        });
        assert.equal(hist02.items[0]?.operation, "sync");
        assert.equal(hist02.items[0]?.originTurnId, undefined);
        assert.ok(
          hist02.items[0]?.items[0]?.content?.includes("custom_meta: keep-me"),
        );

        // Introduce invalid field, missing ref, duplicate ID, self-dep, and cycle in one batch of edits.
        writeFileSync(
          path.join(issuesDir, "03.md"),
          '---\nid: "03"\nstatus: ""\nblocked_by: []\n---\n# Invalid\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "04.md"),
          '---\nid: "04"\nstatus: "open"\nblocked_by: ["99"]\n---\n# Missing\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "05a.md"),
          '---\nid: "05"\nstatus: "open"\n---\n# Dup A\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "05b.md"),
          '---\nid: "05"\nstatus: "open"\n---\n# Dup B\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "06.md"),
          '---\nid: "06"\nstatus: "open"\nblocked_by: ["06"]\n---\n# Self\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "07.md"),
          '---\nid: "07"\nstatus: "open"\nblocked_by: ["08"]\n---\n# Cyc 7\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "08.md"),
          '---\nid: "08"\nstatus: "open"\nblocked_by: ["07"]\n---\n# Cyc 8\n',
          "utf8",
        );

        const brokenCheck = await client.checkGraph();
        assert.equal(brokenCheck.ok, false);
        for (const expectedCode of [
          "TICKET_FILE_INVALID",
          "MISSING_PREREQUISITE",
          "DUPLICATE_TICKET_ID",
          "SELF_DEPENDENCY",
          "DEPENDENCY_CYCLE",
        ]) {
          assert.ok(
            brokenCheck.issues.some((issue) => issue.code === expectedCode),
            `Expected issue code ${expectedCode}`,
          );
        }

        // Fix only ticket 06's self-dependency; all other pending issues must remain intact.
        await client.updateTicketDeps({ ticketId: "06", blockedBy: [] });
        const partialCheck = await client.checkGraph();
        assert.equal(partialCheck.ok, false);
        assert.equal(
          partialCheck.issues.some((issue) => issue.code === "SELF_DEPENDENCY"),
          false,
        );
        for (const remainingCode of [
          "TICKET_FILE_INVALID",
          "MISSING_PREREQUISITE",
          "DUPLICATE_TICKET_ID",
          "DEPENDENCY_CYCLE",
        ]) {
          assert.ok(
            partialCheck.issues.some((issue) => issue.code === remainingCode),
            `Expected remaining issue code ${remainingCode}`,
          );
        }

        // Pure local ticket graph never creates node state files or fetches referenced links.
        assert.equal(existsSync(path.join(stateDir, "star.sqlite")), false);
        assert.equal(existsSync(path.join(stateDir, "config.json")), false);
        assert.equal(
          existsSync(path.join(stateDir, "node-identity.json")),
          false,
        );
        assert.deepStrictEqual(trapHits, []);
      });
    } finally {
      await new Promise<void>((resolve) => {
        trapServer.close(() => resolve());
      });
    }
  });
});
