import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { createTicketsClient } from "../../src/tickets/index.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

function parseJson<T>(raw: string): {
  readonly schemaVersion: string;
  readonly command: string;
  readonly outputMode: string;
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
} {
  return JSON.parse(raw) as {
    readonly schemaVersion: string;
    readonly command: string;
    readonly outputMode: string;
    readonly kind: string;
    readonly variant: string;
    readonly data: T;
  };
}

void describe("star tickets CLI", () => {
  void it(
    "exposes help and structured schema contracts without starting a daemon",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const rootHelp = await runSourceCliCommand({
          args: ["--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(rootHelp.exitCode, 0);
        assert.equal(rootHelp.stdout.includes("tickets"), true);

        const subcommands = [
          "init",
          "check",
          "create",
          "show",
          "list",
          "status",
          "deps",
        ];
        const groupHelp = await runSourceCliCommand({
          args: ["tickets", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(groupHelp.exitCode, 0);
        for (const sub of subcommands) {
          assert.equal(groupHelp.stdout.includes(sub), true);
        }

        const groupSchema = await runSourceCliCommand({
          args: ["tickets", "--schema"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(groupSchema.exitCode, 0);
        const dir = JSON.parse(groupSchema.stdout) as {
          readonly commands?: ReadonlyArray<{ readonly name?: string }>;
        };
        const names = (dir.commands ?? []).map((entry) => entry.name);
        for (const sub of subcommands) {
          assert.equal(
            groupSchema.stdout.includes(`"${sub}"`) || names.includes(sub),
            true,
          );
        }

        for (const sub of subcommands) {
          const inputSchema = await runSourceCliCommand({
            args: ["tickets", sub, "--schema=input"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(inputSchema.exitCode, 0);
          const successSchema = await runSourceCliCommand({
            args: ["tickets", sub, "--schema=success:structured"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(successSchema.exitCode, 0);
          const failureSchema = await runSourceCliCommand({
            args: ["tickets", sub, "--schema=failures:structured"],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(failureSchema.exitCode, 0);
        }

        assert.deepStrictEqual(readdirSync(envCtx.stateDir), []);
        assert.equal(existsSync(envCtx.socketPath), false);
      });
    },
  );

  void it(
    "alternates CLI and SDK init/create/edit/show/list purely locally without daemon, harnesses, or Hub",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const initRes = await runSourceCliCommand({
          args: [
            "tickets",
            "init",
            "--tickets-dir",
            "issues",
            "--completed-status",
            "done",
            "--completed-status",
            "resolved",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(initRes.exitCode, 0, initRes.stderr);
        const initJson = parseJson<{
          readonly configPath: string;
          readonly ticketGraphId: string;
          readonly ticketsDir: string;
          readonly completedStatuses: readonly string[];
        }>(initRes.stdout);
        assert.equal(initJson.kind, "data");
        assert.equal(initJson.data.ticketsDir, "issues");
        assert.deepStrictEqual(initJson.data.completedStatuses, [
          "done",
          "resolved",
        ]);
        assert.match(initJson.data.ticketGraphId, /^tg_[0-9a-f]{24}$/u);

        const sdk = createTicketsClient({ cwd: envCtx.repoDir });
        const sdkCreated = await sdk.createTicket({
          id: "01",
          status: "open",
          body: "# SDK Ticket\n\nMissing ref: /no/such/file.md\nURL: https://example.invalid/doc\nCommit: abcdef0123456789abcdef0123456789abcdef01\n",
        });

        const cliCreatedRes = await runSourceCliCommand({
          args: [
            "tickets",
            "create",
            "--id",
            "1",
            "--status",
            "resolved",
            "--blocked-by",
            "01",
            "--body-stdin",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: "# CLI Ticket One\n\nExact stdin body.\n",
        });
        assert.equal(cliCreatedRes.exitCode, 0, cliCreatedRes.stderr);
        const cliCreated = parseJson<{
          readonly ticket: {
            readonly id: string;
            readonly completed: boolean;
            readonly blockedBy: readonly string[];
          };
        }>(cliCreatedRes.stdout);
        assert.equal(cliCreated.data.ticket.id, "1");
        assert.equal(cliCreated.data.ticket.completed, true);
        assert.deepStrictEqual(cliCreated.data.ticket.blockedBy, ["01"]);

        // Duplicate ID via CLI fails without altering original.
        const origZeroOne = readFileSync(sdkCreated.ticket.filePath, "utf8");
        const dupRes = await runSourceCliCommand({
          args: ["tickets", "create", "--id", "01", "--status", "done"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(dupRes.exitCode, 1);
        const dupErr = parseJson<{ readonly code: string }>(dupRes.stderr);
        assert.equal(dupErr.variant, "conflict");
        assert.equal(dupErr.data.code, "TICKET_ID_ALREADY_EXISTS");
        assert.equal(
          readFileSync(sdkCreated.ticket.filePath, "utf8"),
          origZeroOne,
        );

        // Move and edit ticket 01 directly like an editor, then read via CLI in structured & text modes.
        const movedDir = path.join(envCtx.repoDir, "issues", "sub");
        mkdirSync(movedDir, { recursive: true });
        const movedPath = path.join(movedDir, "renamed-01.md");
        renameSync(sdkCreated.ticket.filePath, movedPath);
        const edited = origZeroOne.replace(
          "# SDK Ticket",
          "# Edited Ticket Title",
        );
        writeFileSync(movedPath, edited, "utf8");
        const mtimeBefore = statSync(movedPath).mtimeMs;

        const showRes = await runSourceCliCommand({
          args: ["tickets", "show", "01"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(showRes.exitCode, 0, showRes.stderr);
        const shown = parseJson<{
          readonly ticket: {
            readonly id: string;
            readonly title?: string;
            readonly body: string;
            readonly filePath: string;
          };
        }>(showRes.stdout);
        assert.equal(shown.data.ticket.id, "01");
        assert.equal(shown.data.ticket.title, "Edited Ticket Title");
        assert.equal(shown.data.ticket.filePath, movedPath);
        assert.equal(shown.data.ticket.body.includes("/no/such/file.md"), true);
        assert.equal(
          shown.data.ticket.body.includes("https://example.invalid/doc"),
          true,
        );
        assert.equal(
          shown.data.ticket.body.includes(
            "abcdef0123456789abcdef0123456789abcdef01",
          ),
          true,
        );

        const listTextRes = await runSourceCliCommand({
          args: ["tickets", "list", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(listTextRes.exitCode, 0, listTextRes.stderr);
        assert.equal(listTextRes.stdout.includes("01"), true);
        assert.equal(listTextRes.stdout.includes("1"), true);

        const showTextRes = await runSourceCliCommand({
          args: ["tickets", "show", "01", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(showTextRes.exitCode, 0, showTextRes.stderr);
        assert.equal(
          showTextRes.stdout.includes("# Edited Ticket Title"),
          true,
        );

        // Queries must never rewrite files or create daemon/state artifacts.
        assert.equal(readFileSync(movedPath, "utf8"), edited);
        assert.equal(statSync(movedPath).mtimeMs, mtimeBefore);
        assert.deepStrictEqual(readdirSync(envCtx.stateDir), []);
        assert.equal(existsSync(envCtx.socketPath), false);
        assert.deepStrictEqual(
          readdirSync(envCtx.repoDir)
            .filter((name) => name !== ".git" && name !== "README.md")
            .toSorted(),
          ["issues", "star-tickets.json"],
        );
      });
    },
  );

  void it(
    "reports unsupported legacy Tickets 2.0 format cleanly via CLI without touching originals",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const legacyConfigPath = path.join(envCtx.repoDir, "ticket-graph.json");
        const legacyContent = JSON.stringify({
          $schema: "https://example.com/@ykdz/tickets/ticket-graph.schema.json",
          tickets: "issues",
          completion: { values: ["done"] },
        });
        writeFileSync(legacyConfigPath, legacyContent, "utf8");

        const res = await runSourceCliCommand({
          args: ["tickets", "list", "--config", "ticket-graph.json"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(res.exitCode, 1);
        const err = parseJson<{ readonly code: string }>(res.stderr);
        assert.equal(err.variant, "unsupportedFormat");
        assert.equal(err.data.code, "UNSUPPORTED_LEGACY_TICKET_FORMAT");
        assert.equal(readFileSync(legacyConfigPath, "utf8"), legacyContent);

        const textRes = await runSourceCliCommand({
          args: [
            "tickets",
            "list",
            "--config",
            "ticket-graph.json",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(textRes.exitCode, 1);
        assert.equal(
          textRes.stderr.includes("UNSUPPORTED_LEGACY_TICKET_FORMAT"),
          true,
        );
      });
    },
  );

  void it(
    "supports direct prerequisite filtering, free status updates, deps edits, and read-only check diagnostics across CLI and SDK",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdk = createTicketsClient({ cwd: envCtx.repoDir });
        await sdk.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        await sdk.createTicket({ id: "A", status: "open", body: "# A\n" });
        await sdk.createTicket({
          id: "B",
          status: "open",
          blockedBy: ["A"],
          body: "# B\n",
        });
        await sdk.createTicket({
          id: "C",
          status: "in-progress",
          blockedBy: ["B"],
          body: "# C\n",
        });

        const bPath = path.join(envCtx.repoDir, "issues", "B.md");
        const bCrlf = [
          "---",
          'id: "B"',
          "owner: cli-user",
          'status: "open" # keep',
          'blocked_by: ["A"]',
          "---",
          "",
          "# B",
          "",
          "Body preserved.",
        ].join("\r\n");
        writeFileSync(bPath, bCrlf, "utf8");

        // Complete B while A is open -> C has no unfinished direct prerequisites.
        const completeB = await runSourceCliCommand({
          args: ["tickets", "status", "B", "--status", "resolved"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(completeB.exitCode, 0, completeB.stderr);
        assert.equal(
          readFileSync(bPath, "utf8"),
          bCrlf.replace('status: "open" # keep', 'status: "resolved" # keep'),
        );

        const showCUnblocked = await runSourceCliCommand({
          args: ["tickets", "show", "C"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(showCUnblocked.exitCode, 0, showCUnblocked.stderr);
        const showCJson = parseJson<{
          readonly ticket: {
            readonly completed: boolean;
            readonly blockedBy: readonly string[];
            readonly unfinishedDirectPrerequisites: readonly string[];
          };
        }>(showCUnblocked.stdout);
        assert.equal(showCJson.data.ticket.completed, false);
        assert.deepStrictEqual(showCJson.data.ticket.blockedBy, ["B"]);
        assert.deepStrictEqual(
          showCJson.data.ticket.unfinishedDirectPrerequisites,
          [],
        );

        const listUnblocked = await runSourceCliCommand({
          args: ["tickets", "list", "--filter", "unblocked"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(listUnblocked.exitCode, 0, listUnblocked.stderr);
        assert.deepStrictEqual(
          parseJson<{ readonly items: ReadonlyArray<{ readonly id: string }> }>(
            listUnblocked.stdout,
          ).data.items.map((item) => item.id),
          ["A", "C"],
        );

        const listStatus = await runSourceCliCommand({
          args: ["tickets", "list", "--status", "resolved"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(listStatus.exitCode, 0, listStatus.stderr);
        assert.deepStrictEqual(
          parseJson<{ readonly items: ReadonlyArray<{ readonly id: string }> }>(
            listStatus.stdout,
          ).data.items.map((item) => item.id),
          ["B"],
        );

        // Reopen B via SDK; C is blocked again via CLI text & structured output.
        await sdk.updateTicketStatus({ ticketIds: ["B"], status: "open" });
        const listBlockedText = await runSourceCliCommand({
          args: ["tickets", "list", "--filter", "blocked", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(listBlockedText.exitCode, 0, listBlockedText.stderr);
        assert.equal(listBlockedText.stdout.includes("B"), true);
        assert.equal(listBlockedText.stdout.includes("C"), true);
        assert.equal(listBlockedText.stdout.includes("Unfinished:"), false);
        const showCText = await runSourceCliCommand({
          args: ["tickets", "show", "C", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(showCText.exitCode, 0, showCText.stderr);
        assert.equal(
          showCText.stdout.includes("UnfinishedDirectPrerequisites: B"),
          true,
        );

        // Multi-ticket status update via CLI.
        const multiStatus = await runSourceCliCommand({
          args: ["tickets", "status", "A", "C", "--status", "reviewing"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(multiStatus.exitCode, 0, multiStatus.stderr);
        assert.deepStrictEqual(
          parseJson<{
            readonly items: ReadonlyArray<{
              readonly ticketId: string;
              readonly afterStatus: string;
            }>;
          }>(multiStatus.stdout).data.items.map((item) => [
            item.ticketId,
            item.afterStatus,
          ]),
          [
            ["A", "reviewing"],
            ["C", "reviewing"],
          ],
        );

        // Backfill 16 and make it a prerequisite of 15 via CLI, rejecting invalid usages & cycles.
        await sdk.createTicket({ id: "15", status: "open", body: "# 15\n" });
        await sdk.createTicket({ id: "16", status: "open", body: "# 16\n" });

        const missingFlagRes = await runSourceCliCommand({
          args: ["tickets", "deps", "15"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingFlagRes.exitCode, 2);

        const conflictingFlagRes = await runSourceCliCommand({
          args: ["tickets", "deps", "15", "--set", "16", "--clear"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(conflictingFlagRes.exitCode, 2);

        const setDepsRes = await runSourceCliCommand({
          args: ["tickets", "deps", "15", "--set", "16"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(setDepsRes.exitCode, 0, setDepsRes.stderr);
        assert.deepStrictEqual(
          parseJson<{
            readonly beforeBlockedBy: readonly string[];
            readonly afterBlockedBy: readonly string[];
          }>(setDepsRes.stdout).data.afterBlockedBy,
          ["16"],
        );

        const cycleRes = await runSourceCliCommand({
          args: ["tickets", "deps", "16", "--set", "15"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cycleRes.exitCode, 1);
        const cycleErr = parseJson<{
          readonly code: string;
          readonly field?: string;
          readonly cyclePath?: readonly string[];
        }>(cycleRes.stderr);
        assert.equal(cycleErr.variant, "conflict");
        assert.equal(cycleErr.data.code, "DEPENDENCY_CYCLE");
        assert.equal(cycleErr.data.field, "blocked_by");
        assert.deepStrictEqual(cycleErr.data.cyclePath, ["16", "15", "16"]);

        const clearDepsRes = await runSourceCliCommand({
          args: ["tickets", "deps", "15", "--clear"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(clearDepsRes.exitCode, 0, clearDepsRes.stderr);
        assert.deepStrictEqual(
          (await sdk.showTicket({ ticketId: "15" })).ticket.blockedBy,
          [],
        );

        // Clean check passes with exit 0.
        const cleanCheck = await runSourceCliCommand({
          args: ["tickets", "check"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cleanCheck.exitCode, 0, cleanCheck.stderr);
        assert.equal(
          parseJson<{ readonly ok: boolean }>(cleanCheck.stdout).data.ok,
          true,
        );

        // Inject multiple unrelated errors: check exits 1 with exact diagnostics, list fails loudly,
        // and fixing the cycle via deps still works while unrelated issues remain.
        const issuesDir = path.join(envCtx.repoDir, "issues");
        writeFileSync(
          path.join(issuesDir, "legacy.md"),
          "---\nstatus: open\n---\n# Legacy\n",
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

        const dirtyCheck = await runSourceCliCommand({
          args: ["tickets", "check"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(dirtyCheck.exitCode, 1);
        const dirtyPayload = parseJson<{
          readonly ok: boolean;
          readonly issues: ReadonlyArray<{
            readonly code: string;
            readonly cyclePath?: readonly string[];
          }>;
        }>(dirtyCheck.stderr);
        assert.equal(dirtyPayload.variant, "issuesFound");
        assert.equal(dirtyPayload.data.ok, false);
        assert.equal(
          dirtyPayload.data.issues.some(
            (issue) =>
              issue.code === "DEPENDENCY_CYCLE" &&
              JSON.stringify(issue.cyclePath) ===
                JSON.stringify(["70", "71", "70"]),
          ),
          true,
        );
        assert.equal(
          dirtyPayload.data.issues.some(
            (issue) => issue.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
          ),
          true,
        );

        const dirtyCheckText = await runSourceCliCommand({
          args: ["tickets", "check", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(dirtyCheckText.exitCode, 1);
        assert.equal(dirtyCheckText.stderr.includes("70 -> 71 -> 70"), true);

        const brokenList = await runSourceCliCommand({
          args: ["tickets", "list"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(brokenList.exitCode, 1);
        assert.equal(
          parseJson<{ readonly code: string }>(brokenList.stderr).data.code,
          "UNSUPPORTED_LEGACY_TICKET_FORMAT",
        );

        const breakCycle = await runSourceCliCommand({
          args: ["tickets", "deps", "70", "--clear"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(breakCycle.exitCode, 0, breakCycle.stderr);

        const recheck = await runSourceCliCommand({
          args: ["tickets", "check"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(recheck.exitCode, 1);
        const recheckIssues = parseJson<{
          readonly issues: ReadonlyArray<{ readonly code: string }>;
        }>(recheck.stderr).data.issues;
        assert.equal(
          recheckIssues.some((issue) => issue.code === "DEPENDENCY_CYCLE"),
          false,
        );
        assert.equal(
          recheckIssues.some(
            (issue) => issue.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
          ),
          true,
        );

        assert.deepStrictEqual(readdirSync(envCtx.stateDir), []);
        assert.equal(existsSync(envCtx.socketPath), false);
      });
    },
  );
});
