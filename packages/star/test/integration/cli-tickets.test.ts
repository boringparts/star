import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  chownSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { createTicketsClient } from "../../src/tickets/index.ts";
import {
  runSourceCliCommand,
  withIsolatedTestEnv,
} from "../support/test-harness.ts";

const STAR_CLI_ENTRY = fileURLToPath(
  new URL("../../src/cli.ts", import.meta.url),
);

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
          "batch",
          "show",
          "list",
          "status",
          "deps",
          "history",
          "sync",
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
        assert.deepStrictEqual(
          readdirSync(envCtx.stateDir).filter((name) =>
            name.startsWith("tickets.sqlite"),
          ).length > 0,
          true,
        );
        assert.equal(
          readdirSync(envCtx.stateDir).some(
            (name) =>
              name === "star.sqlite" ||
              name === "node-identity.json" ||
              name === "config.json",
          ),
          false,
        );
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
        const sdk = createTicketsClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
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

        // Multi-ticket status update via CLI (both structured and concise text output).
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

        const mixedStatusText = await runSourceCliCommand({
          args: [
            "tickets",
            "status",
            "A",
            "C",
            "--status",
            "reviewing",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(mixedStatusText.exitCode, 0, mixedStatusText.stderr);
        assert.equal(
          mixedStatusText.stdout.includes("  A  reviewing (unchanged)"),
          true,
        );
        assert.equal(
          mixedStatusText.stdout.includes("  C  reviewing (unchanged)"),
          true,
        );
        for (const forbidden of [
          "fileWritten=",
          "fileState=",
          "historyState=",
          "completed=",
          "file=",
        ]) {
          assert.equal(mixedStatusText.stdout.includes(forbidden), false);
        }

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
        const setDepsJson = parseJson<{
          readonly beforeBlockedBy: readonly string[];
          readonly afterBlockedBy: readonly string[];
          readonly fileWritten: boolean;
          readonly fileState: string;
        }>(setDepsRes.stdout).data;
        assert.deepStrictEqual(setDepsJson.afterBlockedBy, ["16"]);
        assert.equal(setDepsJson.fileWritten, true);
        assert.equal(setDepsJson.fileState, "written");

        const noopDepsText = await runSourceCliCommand({
          args: ["tickets", "deps", "15", "--set", "16", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(noopDepsText.exitCode, 0, noopDepsText.stderr);
        assert.equal(
          noopDepsText.stdout.includes("  15  blocked_by: 16 (unchanged)"),
          true,
        );
        for (const forbidden of [
          "fileWritten=",
          "fileState=",
          "BeforeBlockedBy:",
          "AfterBlockedBy:",
          "File:",
        ]) {
          assert.equal(noopDepsText.stdout.includes(forbidden), false);
        }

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

        assert.equal(
          readdirSync(envCtx.stateDir).some(
            (name) =>
              name === "star.sqlite" ||
              name === "node-identity.json" ||
              name === "config.json",
          ),
          false,
        );
        assert.equal(existsSync(envCtx.socketPath), false);
      });
    },
  );

  void it(
    "queries local history identically via CLI and SDK across moves, worktree deletion, fresh stateDir copies, ID rules, and history gaps without starting a daemon",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const secretToken = "cli-secret-ingest-token-canary-98765";
        const privateEnvCanary = "cli-private-env-canary-54321";
        // Pass an unpaired token alongside a private env canary so the run stays
        // strictly local (no ephemeral_env Hub archiving or daemon startup) while
        // still verifying neither secret is persisted in tickets.sqlite.
        const envWithSecrets = {
          ...envCtx.env,
          STAR_HUB_INGEST_TOKEN: secretToken,
          STAR_PRIVATE_TEST_CANARY: privateEnvCanary,
        };
        const projectDir = path.join(envCtx.rootDir, "proj-a");
        const movedDir = path.join(envCtx.rootDir, "proj-a-moved");
        const copiedDir = path.join(envCtx.rootDir, "proj-a-copy");
        const freshStateDir = path.join(envCtx.rootDir, "fresh-state");
        const corruptStateDir = path.join(envCtx.rootDir, "corrupt-state");
        mkdirSync(projectDir, { recursive: true });
        mkdirSync(corruptStateDir, { recursive: true });

        // Initialize and write tickets via CLI and SDK.
        const initRes = await runSourceCliCommand({
          args: [
            "tickets",
            "init",
            "--tickets-dir",
            "issues",
            "--completed-status",
            "resolved",
          ],
          cwd: projectDir,
          env: envWithSecrets,
        });
        assert.equal(initRes.exitCode, 0, initRes.stderr);
        assert.equal(initRes.stderr, "");
        const graphId = parseJson<{
          readonly ticketGraphId: string;
          readonly historyRecorded: boolean;
        }>(initRes.stdout).data.ticketGraphId;

        const create01 = await runSourceCliCommand({
          args: [
            "tickets",
            "create",
            "--status",
            "open",
            "--body",
            "# Ticket 01\n\nInitial body 01.\n",
          ],
          cwd: projectDir,
          env: envWithSecrets,
        });
        assert.equal(create01.exitCode, 0, create01.stderr);
        assert.equal(create01.stderr, "");

        const sdk = createTicketsClient({
          cwd: projectDir,
          env: envWithSecrets,
        });
        const ticket02 = await sdk.createTicket({
          status: "open",
          body: "# Ticket 02\n\nInitial body 02.\n",
        });
        assert.equal(ticket02.ticket.id, "02");

        // Edit 01 directly like an editor before referencing it from 02's deps.
        const path01 = path.join(projectDir, "issues", "01.md");
        writeFileSync(
          path01,
          readFileSync(path01, "utf8").replace(
            "Initial body 01.",
            "EDITOR-ONLY-CLI-01",
          ),
          "utf8",
        );
        const depsRes = await runSourceCliCommand({
          args: ["tickets", "deps", "02", "--set", "01"],
          cwd: projectDir,
          env: envWithSecrets,
        });
        assert.equal(depsRes.exitCode, 0, depsRes.stderr);
        assert.equal(depsRes.stderr, "");

        // Move project dir, update status of 02, then query CLI vs SDK history parity.
        renameSync(projectDir, movedDir);
        const statusRes = await runSourceCliCommand({
          args: ["tickets", "status", "02", "--status", "resolved"],
          cwd: movedDir,
          env: envWithSecrets,
        });
        assert.equal(statusRes.exitCode, 0, statusRes.stderr);

        const cliHist = await runSourceCliCommand({
          args: ["tickets", "history", "--include-content"],
          cwd: movedDir,
          env: envWithSecrets,
        });
        assert.equal(cliHist.exitCode, 0, cliHist.stderr);
        assert.equal(cliHist.stderr, "");
        const cliHistData = parseJson<{
          readonly ticketGraphId?: string;
          readonly items: readonly unknown[];
        }>(cliHist.stdout).data;

        const movedSdk = createTicketsClient({
          cwd: movedDir,
          env: envWithSecrets,
        });
        const sdkHistData = await movedSdk.listHistory({
          includeContent: true,
        });
        assert.deepStrictEqual(cliHistData, sdkHistData);
        assert.equal(cliHist.stdout.includes("EDITOR-ONLY-CLI-01"), false);
        assert.equal(cliHist.stdout.includes(secretToken), false);
        assert.equal(cliHist.stdout.includes(privateEnvCanary), false);
        assert.equal(cliHist.stdout.includes("--include-content"), false);

        // Mutually exclusive --config and --graph-id must exit 2.
        const bothFlags = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--config",
            "star-tickets.json",
            "--graph-id",
            graphId,
          ],
          cwd: movedDir,
          env: envCtx.env,
        });
        assert.equal(bothFlags.exitCode, 2);

        // Pagination via --limit and --cursor matches SDK exactly.
        const page1Res = await runSourceCliCommand({
          args: ["tickets", "history", "--limit", "2"],
          cwd: movedDir,
          env: envCtx.env,
        });
        assert.equal(page1Res.exitCode, 0, page1Res.stderr);
        const page1 = parseJson<{
          readonly items: ReadonlyArray<{ readonly observationId: string }>;
          readonly nextCursor?: string;
        }>(page1Res.stdout).data;
        assert.equal(page1.items.length, 2);
        assert.ok(page1.nextCursor !== undefined);

        const page2Res = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--limit",
            "2",
            "--cursor",
            page1.nextCursor,
          ],
          cwd: movedDir,
          env: envCtx.env,
        });
        assert.equal(page2Res.exitCode, 0, page2Res.stderr);
        const page2 = parseJson<{
          readonly items: ReadonlyArray<{ readonly observationId: string }>;
        }>(page2Res.stdout).data;
        assert.deepStrictEqual(
          [...page1.items, ...page2.items].map((obs) => obs.observationId),
          sdkHistData.items.slice(0, 4).map((obs) => obs.observationId),
        );

        // Copy to fresh STAR_STATE_DIR: current state readable, history empty.
        cpSync(movedDir, copiedDir, { recursive: true });
        const freshEnv = { ...envCtx.env, STAR_STATE_DIR: freshStateDir };
        const freshHist = await runSourceCliCommand({
          args: ["tickets", "history"],
          cwd: copiedDir,
          env: freshEnv,
        });
        assert.equal(freshHist.exitCode, 0, freshHist.stderr);
        assert.deepStrictEqual(
          parseJson<{ readonly items: readonly unknown[] }>(freshHist.stdout)
            .data.items,
          [],
        );

        // Delete original worktree completely; --graph-id still returns full history in original stateDir.
        rmSync(movedDir, { recursive: true, force: true });
        const afterDelete = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph-id",
            graphId,
            "--ticket",
            "02",
            "--include-content",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(afterDelete.exitCode, 0, afterDelete.stderr);
        const afterDeleteData = parseJson<{
          readonly ticketGraphId?: string;
          readonly ticketId?: string;
          readonly items: ReadonlyArray<{ readonly operation: string }>;
        }>(afterDelete.stdout).data;
        assert.equal(afterDeleteData.ticketGraphId, graphId);
        assert.equal(afterDeleteData.ticketId, "02");
        assert.deepStrictEqual(
          afterDeleteData.items.map((obs) => obs.operation),
          ["status", "deps", "create"],
        );

        const afterDeleteText = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph-id",
            graphId,
            "--ticket",
            "02",
            "--include-content",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(afterDeleteText.exitCode, 0, afterDeleteText.stderr);
        assert.equal(afterDeleteText.stdout.includes(graphId), true);
        assert.equal(afterDeleteText.stdout.includes("open -> resolved"), true);
        assert.equal(afterDeleteText.stdout.includes("Initial body 02."), true);

        // Corrupt stateDir: CLI write keeps file, exits 0, reports historyRecorded=false & historyGap in structured and text output.
        writeFileSync(
          path.join(corruptStateDir, "tickets.sqlite"),
          "corrupt-sqlite-bytes",
          "utf8",
        );
        const corruptEnv = { ...envCtx.env, STAR_STATE_DIR: corruptStateDir };
        const gapWriteRes = await runSourceCliCommand({
          args: [
            "tickets",
            "create",
            "--id",
            "09",
            "--status",
            "open",
            "--body",
            "# Gap ticket\n",
            "--output",
            "text",
          ],
          cwd: copiedDir,
          env: corruptEnv,
        });
        assert.equal(gapWriteRes.exitCode, 0, gapWriteRes.stderr);
        assert.equal(
          gapWriteRes.stdout.includes("HistoryRecorded: false"),
          true,
        );
        assert.equal(
          gapWriteRes.stdout.includes("TICKET_HISTORY_CORRUPT"),
          true,
        );
        assert.equal(existsSync(path.join(copiedDir, "issues", "09.md")), true);

        const corruptHistRes = await runSourceCliCommand({
          args: ["tickets", "history", "--graph-id", graphId],
          cwd: envCtx.repoDir,
          env: corruptEnv,
        });
        assert.equal(corruptHistRes.exitCode, 1);
        assert.equal(
          parseJson<{ readonly code: string }>(corruptHistRes.stderr).data.code,
          "TICKET_HISTORY_CORRUPT",
        );

        // No daemon state files or socket created anywhere.
        assert.equal(existsSync(envCtx.socketPath), false);
        assert.equal(
          readdirSync(envCtx.stateDir).some(
            (name) =>
              name === "star.sqlite" ||
              name === "node-identity.json" ||
              name === "config.json",
          ),
          false,
        );
      });
    },
  );

  void it(
    "supports batch create/backfill via --input and --input-stdin with pre-check rejection, partial failure recovery, and history gaps without starting a daemon",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdk = createTicketsClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        await sdk.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        await sdk.createTicket({
          id: "01",
          status: "resolved",
          body: "# Old 01\n",
        });
        const old02 = await sdk.createTicket({
          id: "02",
          status: "open",
          body: "# Deleted 02\n",
        });
        rmSync(old02.ticket.filePath);

        const batchFile = path.join(envCtx.rootDir, "batch.json");
        writeFileSync(
          batchFile,
          JSON.stringify({
            tickets: [
              {
                ref: "unpadded",
                id: "1",
                status: "open",
                blockedBy: ["core"],
                body: "# Unpadded 1\n",
              },
              {
                ref: "core",
                status: "open",
                blockedBy: ["01"],
                body: "# Core\n",
              },
            ],
          }),
          "utf8",
        );

        // Enforce --input / --input-stdin mutual exclusion and requirement (exit 2).
        const missingSrc = await runSourceCliCommand({
          args: ["tickets", "batch"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingSrc.exitCode, 2);

        const bothSrc = await runSourceCliCommand({
          args: ["tickets", "batch", "--input", batchFile, "--input-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: JSON.stringify({ tickets: [] }),
        });
        assert.equal(bothSrc.exitCode, 2);

        // Batch via --input file (structured).
        const fileRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input", batchFile],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(fileRes.exitCode, 0, fileRes.stderr);
        const fileData = parseJson<{
          readonly refToTicketId: Record<string, string>;
          readonly historyRecorded: boolean;
          readonly items: ReadonlyArray<{
            readonly ref?: string;
            readonly ticketId: string;
            readonly fileState: string;
            readonly historyState: string;
          }>;
        }>(fileRes.stdout).data;
        assert.equal(fileData.historyRecorded, true);
        assert.deepStrictEqual(fileData.refToTicketId, {
          unpadded: "1",
          core: "03",
        });
        assert.deepStrictEqual(
          fileData.items.map((item) => [
            item.ticketId,
            item.fileState,
            item.historyState,
          ]),
          [
            ["1", "written", "recorded"],
            ["03", "written", "recorded"],
          ],
        );

        // Batch via --input-stdin (text output).
        const stdinRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: JSON.stringify({
            tickets: [
              {
                ref: "next",
                status: "open",
                blockedBy: ["03", "1"],
                body: "# Next\n",
              },
            ],
          }),
        });
        assert.equal(stdinRes.exitCode, 0, stdinRes.stderr);
        assert.equal(stdinRes.stdout.includes("RefToTicketId: next=04"), true);
        assert.equal(stdinRes.stdout.includes("fileState=written"), true);

        // Invalid JSON and unknown root keys fail cleanly with exit 1 and zero side effects.
        const filesBeforeReject = readdirSync(
          path.join(envCtx.repoDir, "issues"),
        ).toSorted();
        const histCountBeforeReject = (await sdk.listHistory()).items.length;

        const badJsonRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: "{not-json",
        });
        assert.equal(badJsonRes.exitCode, 1);
        assert.equal(
          parseJson<{ readonly code: string }>(badJsonRes.stderr).data.code,
          "INVALID_ARGUMENT",
        );

        const unknownRootRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: JSON.stringify({ tickets: [], configPath: "other.json" }),
        });
        assert.equal(unknownRootRes.exitCode, 1);
        assert.equal(
          parseJson<{ readonly code: string }>(unknownRootRes.stderr).data.code,
          "INVALID_ARGUMENT",
        );

        // Pre-check rejection via CLI reports issues without writing files or history.
        const rejectRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: JSON.stringify({
            tickets: [
              {
                ref: "a",
                id: "10",
                status: "open",
                blockedBy: ["b", "missing-id"],
                body: "# A\n",
              },
              {
                ref: "b",
                id: "11",
                status: "open",
                blockedBy: ["a"],
                body: "# B\n",
              },
            ],
          }),
        });
        assert.equal(rejectRes.exitCode, 1);
        const rejectPayload = parseJson<{
          readonly code: string;
          readonly issues?: ReadonlyArray<{
            readonly code: string;
            readonly cyclePath?: readonly string[];
          }>;
        }>(rejectRes.stderr).data;
        assert.ok(
          rejectPayload.issues?.some(
            (issue) => issue.code === "MISSING_PREREQUISITE",
          ),
        );
        assert.ok(
          rejectPayload.issues?.some(
            (issue) =>
              issue.code === "DEPENDENCY_CYCLE" &&
              JSON.stringify(issue.cyclePath) ===
                JSON.stringify(["10", "11", "10"]),
          ),
        );
        assert.deepStrictEqual(
          readdirSync(path.join(envCtx.repoDir, "issues")).toSorted(),
          filesBeforeReject,
        );
        assert.equal(
          (await sdk.listHistory()).items.length,
          histCountBeforeReject,
        );

        // Mid-execution partial failure via CLI (structured + retry to completion).
        const partialRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: JSON.stringify({
            tickets: [
              {
                ref: "p1",
                status: "open",
                filename: "slot.md",
                body: "# P1\n",
              },
              {
                ref: "p2",
                status: "open",
                blockedBy: ["p1"],
                filename: "slot.md/p2.md",
                body: "# P2\n",
              },
              {
                ref: "p3",
                status: "open",
                blockedBy: ["p2"],
                body: "# P3\n",
              },
            ],
          }),
        });
        assert.equal(partialRes.exitCode, 1);
        const partialPayload = parseJson<{
          readonly code: string;
          readonly refToTicketId?: Record<string, string>;
          readonly historyRecorded?: boolean;
          readonly items?: ReadonlyArray<{
            readonly ticketId: string;
            readonly fileState: string;
            readonly historyState: string;
            readonly error?: { readonly code: string };
          }>;
        }>(partialRes.stderr).data;
        assert.equal(partialPayload.code, "TICKET_STORAGE_ERROR");
        assert.equal(partialPayload.historyRecorded, true);
        assert.deepStrictEqual(partialPayload.refToTicketId, {
          p1: "05",
          p2: "06",
          p3: "07",
        });
        assert.deepStrictEqual(
          partialPayload.items?.map((item) => [
            item.ticketId,
            item.fileState,
            item.historyState,
            item.error !== undefined,
          ]),
          [
            ["05", "written", "recorded", false],
            ["06", "failed", "recorded", true],
            ["07", "not_attempted", "not_attempted", false],
          ],
        );

        // Retry only unfinished items using p1's returned ID -> graph check passes.
        const retryRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: JSON.stringify({
            tickets: [
              {
                ref: "p2",
                id: "06",
                status: "open",
                blockedBy: [partialPayload.refToTicketId!.p1!],
                body: "# P2 fixed\n",
              },
              {
                ref: "p3",
                id: "07",
                status: "open",
                blockedBy: ["p2"],
                body: "# P3 fixed\n",
              },
            ],
          }),
        });
        assert.equal(retryRes.exitCode, 0, retryRes.stderr);

        const checkRes = await runSourceCliCommand({
          args: ["tickets", "check"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(checkRes.exitCode, 0, checkRes.stderr);

        // Corrupt stateDir: files stay written, CLI exits 0, reports historyRecorded=false & historyGap in text output.
        const corruptStateDir = path.join(envCtx.rootDir, "corrupt-state");
        mkdirSync(corruptStateDir, { recursive: true });
        writeFileSync(
          path.join(corruptStateDir, "tickets.sqlite"),
          "corrupt-sqlite-bytes",
          "utf8",
        );
        const gapRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin", "--output", "text"],
          cwd: envCtx.repoDir,
          env: { ...envCtx.env, STAR_STATE_DIR: corruptStateDir },
          stdin: JSON.stringify({
            tickets: [
              {
                ref: "gap",
                id: "20",
                status: "open",
                body: "# Gap 20\n",
              },
            ],
          }),
        });
        assert.equal(gapRes.exitCode, 0, gapRes.stderr);
        assert.equal(gapRes.stdout.includes("HistoryRecorded: false"), true);
        assert.equal(gapRes.stdout.includes("TICKET_HISTORY_CORRUPT"), true);
        assert.equal(gapRes.stdout.includes("historyState=failed"), true);
        assert.equal(
          existsSync(path.join(envCtx.repoDir, "issues", "20.md")),
          true,
        );

        // Mid-execution CLI text failure output shows per-item recovery lines.
        const partialTextRes = await runSourceCliCommand({
          args: ["tickets", "batch", "--input-stdin", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
          stdin: JSON.stringify({
            tickets: [
              {
                ref: "t1",
                id: "30",
                status: "open",
                filename: "t-slot.md",
                body: "# T1\n",
              },
              {
                ref: "t2",
                id: "31",
                status: "open",
                filename: "t-slot.md/31.md",
                body: "# T2\n",
              },
              {
                ref: "t3",
                id: "32",
                status: "open",
                body: "# T3\n",
              },
            ],
          }),
        });
        assert.equal(partialTextRes.exitCode, 1);
        assert.equal(
          partialTextRes.stderr.includes("RefToTicketId: t1=30, t2=31, t3=32"),
          true,
        );
        assert.equal(partialTextRes.stderr.includes("fileState=written"), true);
        assert.equal(partialTextRes.stderr.includes("fileState=failed"), true);
        assert.equal(
          partialTextRes.stderr.includes("fileState=not_attempted"),
          true,
        );

        assert.equal(existsSync(envCtx.socketPath), false);
        assert.equal(
          readdirSync(envCtx.stateDir).some(
            (name) =>
              name === "star.sqlite" ||
              name === "node-identity.json" ||
              name === "config.json",
          ),
          false,
        );
      });
    },
  );

  void it(
    "reports per-ticket written/failed/not_attempted and error via star tickets status on mid-execution write failure",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdk = createTicketsClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        await sdk.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        const s0 = await sdk.createTicket({
          id: "00",
          status: "resolved",
          body: "# S0\n",
        });
        const s1 = await sdk.createTicket({
          id: "01",
          status: "open",
          body: "# S1\n",
        });
        const s2 = await sdk.createTicket({
          id: "02",
          status: "open",
          body: "# S2\n",
        });
        const s3 = await sdk.createTicket({
          id: "03",
          status: "open",
          body: "# S3\n",
        });
        const s4 = await sdk.createTicket({
          id: "04",
          status: "open",
          body: "# S4\n",
        });

        // Pre-check rejection leaves all files and history untouched.
        const historyBeforePrecheck = (await sdk.listHistory()).items.length;
        const raw01BeforePrecheck = readFileSync(s1.ticket.filePath, "utf8");
        const precheckRes = await runSourceCliCommand({
          args: [
            "tickets",
            "status",
            "01",
            "99",
            "--status",
            "resolved",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(precheckRes.exitCode, 1);
        assert.equal(precheckRes.stderr.includes("TICKET_NOT_FOUND"), true);
        assert.equal(
          readFileSync(s1.ticket.filePath, "utf8"),
          raw01BeforePrecheck,
        );
        assert.equal(
          (await sdk.listHistory()).items.length,
          historyBeforePrecheck,
        );

        const isRoot = process.getuid?.() === 0;
        const cliEntry = STAR_CLI_ENTRY;
        const issuesDir = path.join(envCtx.repoDir, "issues");
        const dbPath = path.join(envCtx.stateDir, "tickets.sqlite");
        const originalMode = statSync(s2.ticket.filePath).mode & 0o777;
        let stderr = "";
        let exitCode = 0;
        let structuredStderr = "";
        let structuredExitCode = 0;
        try {
          chmodSync(envCtx.rootDir, 0o755);
          chmodSync(envCtx.repoDir, 0o755);
          chmodSync(issuesDir, 0o755);
          chmodSync(envCtx.stateDir, 0o755);
          chmodSync(s2.ticket.filePath, 0o444);
          if (isRoot) {
            chownSync(s0.ticket.filePath, 65534, 65534);
            chownSync(s1.ticket.filePath, 65534, 65534);
            chownSync(s3.ticket.filePath, 65534, 65534);
            chownSync(s4.ticket.filePath, 65534, 65534);
            chownSync(envCtx.stateDir, 65534, 65534);
            chownSync(dbPath, 65534, 65534);
            for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
              if (existsSync(sidecar)) {
                chownSync(sidecar, 65534, 65534);
              }
            }
          }
          try {
            execFileSync(
              process.execPath,
              [
                "--disable-warning=ExperimentalWarning",
                "--conditions=source",
                cliEntry,
                "tickets",
                "status",
                "00",
                "01",
                "02",
                "03",
                "--status",
                "resolved",
                "--output",
                "text",
              ],
              {
                cwd: envCtx.repoDir,
                env: envCtx.env,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
                ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
              },
            );
          } catch (error) {
            const execErr = error as {
              readonly status?: number;
              readonly stderr?: string;
            };
            exitCode = execErr.status ?? 0;
            stderr = execErr.stderr ?? "";
          }
          try {
            execFileSync(
              process.execPath,
              [
                "--disable-warning=ExperimentalWarning",
                "--conditions=source",
                cliEntry,
                "tickets",
                "status",
                "00",
                "04",
                "02",
                "03",
                "--status",
                "resolved",
              ],
              {
                cwd: envCtx.repoDir,
                env: envCtx.env,
                encoding: "utf8",
                stdio: ["ignore", "pipe", "pipe"],
                ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
              },
            );
          } catch (error) {
            const execErr = error as {
              readonly status?: number;
              readonly stderr?: string;
            };
            structuredExitCode = execErr.status ?? 0;
            structuredStderr = execErr.stderr ?? "";
          }
        } finally {
          chmodSync(s2.ticket.filePath, originalMode || 0o644);
          if (isRoot) {
            chownSync(s0.ticket.filePath, 0, 0);
            chownSync(s1.ticket.filePath, 0, 0);
            chownSync(s3.ticket.filePath, 0, 0);
            chownSync(s4.ticket.filePath, 0, 0);
            chownSync(envCtx.stateDir, 0, 0);
            chownSync(dbPath, 0, 0);
          }
        }

        assert.equal(exitCode, 1);
        assert.equal(stderr.includes("TICKET_STORAGE_ERROR"), true);
        assert.equal(
          stderr.includes(
            "  00  resolved (unchanged)  fileState=unchanged  historyState=recorded",
          ),
          true,
        );
        assert.equal(
          stderr.includes(
            "  01  open -> resolved  fileState=written  historyState=recorded",
          ),
          true,
        );
        assert.equal(
          stderr.includes(
            "  02  open -> resolved  fileState=failed  historyState=recorded  error=[TICKET_STORAGE_ERROR]",
          ),
          true,
        );
        assert.equal(
          stderr.includes(
            "  03  open (not_attempted)  fileState=not_attempted  historyState=not_attempted",
          ),
          true,
        );

        assert.equal(structuredExitCode, 1);
        const structuredFailure = parseJson<{
          readonly code: string;
          readonly historyRecorded?: boolean;
          readonly items?: ReadonlyArray<{
            readonly ticketId: string;
            readonly beforeStatus: string;
            readonly afterStatus: string;
            readonly fileWritten: boolean;
            readonly fileState: string;
            readonly historyState: string;
            readonly error?: { readonly code: string };
          }>;
        }>(structuredStderr);
        assert.equal(structuredFailure.data.code, "TICKET_STORAGE_ERROR");
        assert.equal(structuredFailure.data.historyRecorded, true);
        assert.deepStrictEqual(
          structuredFailure.data.items?.map((item) => ({
            ticketId: item.ticketId,
            beforeStatus: item.beforeStatus,
            afterStatus: item.afterStatus,
            fileWritten: item.fileWritten,
            fileState: item.fileState,
            historyState: item.historyState,
            errorCode: item.error?.code,
          })),
          [
            {
              ticketId: "00",
              beforeStatus: "resolved",
              afterStatus: "resolved",
              fileWritten: false,
              fileState: "unchanged",
              historyState: "recorded",
              errorCode: undefined,
            },
            {
              ticketId: "04",
              beforeStatus: "open",
              afterStatus: "resolved",
              fileWritten: true,
              fileState: "written",
              historyState: "recorded",
              errorCode: undefined,
            },
            {
              ticketId: "02",
              beforeStatus: "open",
              afterStatus: "resolved",
              fileWritten: false,
              fileState: "failed",
              historyState: "recorded",
              errorCode: "TICKET_STORAGE_ERROR",
            },
            {
              ticketId: "03",
              beforeStatus: "open",
              afterStatus: "resolved",
              fileWritten: false,
              fileState: "not_attempted",
              historyState: "not_attempted",
              errorCode: undefined,
            },
          ],
        );

        const retryRes = await runSourceCliCommand({
          args: [
            "tickets",
            "status",
            "02",
            "03",
            "--status",
            "resolved",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(retryRes.exitCode, 0, retryRes.stderr);
        assert.equal(retryRes.stdout.includes("  02  open -> resolved"), true);
        assert.equal(retryRes.stdout.includes("  03  open -> resolved"), true);
        assert.equal(retryRes.stdout.includes("fileState="), false);
        assert.equal(
          (await sdk.showTicket({ ticketId: "00" })).ticket.status,
          "resolved",
        );
        assert.equal(
          (await sdk.showTicket({ ticketId: "01" })).ticket.status,
          "resolved",
        );
        assert.equal(
          (await sdk.showTicket({ ticketId: "02" })).ticket.status,
          "resolved",
        );
        assert.equal(
          (await sdk.showTicket({ ticketId: "03" })).ticket.status,
          "resolved",
        );
      });
    },
  );

  void it(
    "supports multi-replica history filtering, tickets-dir-only re-init, explicit sync, and incomplete EACCES sync purely locally via CLI",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const copyA = path.join(envCtx.repoDir, "copy-a");
        const copyB = path.join(envCtx.repoDir, "copy-b");
        const copyFork = path.join(envCtx.repoDir, "copy-fork");
        mkdirSync(copyA, { recursive: true });

        const initRes = await runSourceCliCommand({
          args: [
            "tickets",
            "init",
            "--tickets-dir",
            "issues",
            "--completed-status",
            "resolved",
          ],
          cwd: copyA,
          env: envCtx.env,
        });
        assert.equal(initRes.exitCode, 0, initRes.stderr);
        const initJson = parseJson<{
          readonly ticketGraphId: string;
          readonly configPath: string;
        }>(initRes.stdout);

        const c1 = await runSourceCliCommand({
          args: [
            "tickets",
            "create",
            "--id",
            "01",
            "--status",
            "open",
            "--body",
            "# One\n\nInitial 01.\n",
          ],
          cwd: copyA,
          env: envCtx.env,
        });
        assert.equal(c1.exitCode, 0, c1.stderr);
        const c2 = await runSourceCliCommand({
          args: [
            "tickets",
            "create",
            "--id",
            "02",
            "--status",
            "open",
            "--blocked-by",
            "01",
            "--body",
            "# Two\n\nDepends on 01.\n",
          ],
          cwd: copyA,
          env: envCtx.env,
        });
        assert.equal(c2.exitCode, 0, c2.stderr);

        cpSync(copyA, copyB, { recursive: true });
        cpSync(path.join(copyA, "issues"), path.join(copyFork, "issues"), {
          recursive: true,
        });

        // Diverge ticket 01 across copyA and copyB under the shared ticketGraphId.
        const t1A = path.join(copyA, "issues", "01.md");
        const t1B = path.join(copyB, "issues", "01.md");
        writeFileSync(
          t1A,
          '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# One\n\nCopy A variant.\n',
          "utf8",
        );
        writeFileSync(
          t1B,
          '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# One\n\nCopy B variant.\n',
          "utf8",
        );
        const stA = await runSourceCliCommand({
          args: ["tickets", "status", "01", "--status", "in-progress"],
          cwd: copyA,
          env: envCtx.env,
        });
        assert.equal(stA.exitCode, 0, stA.stderr);
        const stB = await runSourceCliCommand({
          args: ["tickets", "status", "01", "--status", "resolved"],
          cwd: copyB,
          env: envCtx.env,
        });
        assert.equal(stB.exitCode, 0, stB.stderr);

        const histA = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph-id",
            initJson.data.ticketGraphId,
            "--replica",
            copyA,
            "--ticket",
            "01",
            "--include-content",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(histA.exitCode, 0, histA.stderr);
        const histAJson = parseJson<{
          readonly copyRoot?: string;
          readonly items: ReadonlyArray<{
            readonly copyRoot: string;
            readonly operation: string;
            readonly completeness: string;
            readonly items: ReadonlyArray<{ readonly content?: string }>;
          }>;
        }>(histA.stdout);
        assert.equal(histAJson.data.copyRoot, copyA);
        assert.equal(histAJson.data.items.length, 2);
        assert.equal(
          histAJson.data.items.every((obs) => obs.copyRoot === copyA),
          true,
        );
        assert.equal(
          histAJson.data.items[0]?.items[0]?.content?.includes(
            "Copy A variant.",
          ),
          true,
        );

        const histBText = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--config",
            path.join(copyB, "star-tickets.json"),
            "--replica",
            "./copy-b",
            "--ticket",
            "01",
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(histBText.exitCode, 0, histBText.stderr);
        assert.equal(histBText.stdout.includes(`replica=${copyB}`), true);
        assert.equal(
          histBText.stdout.includes("status=open -> resolved"),
          true,
        );

        // Re-initialize copyFork (copied issues dir only) into an independent ticketGraphId.
        const origAHistory = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph-id",
            initJson.data.ticketGraphId,
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const forkOrigT2Raw = readFileSync(
          path.join(copyFork, "issues", "02.md"),
          "utf8",
        );
        const reusedInitRes = await runSourceCliCommand({
          args: [
            "tickets",
            "init",
            "--tickets-dir",
            "issues",
            "--completed-status",
            "done",
          ],
          cwd: copyFork,
          env: envCtx.env,
        });
        assert.equal(reusedInitRes.exitCode, 0, reusedInitRes.stderr);
        const reusedInitJson = parseJson<{
          readonly ticketGraphId: string;
          readonly completedStatuses: readonly string[];
          readonly historyRecorded: boolean;
        }>(reusedInitRes.stdout);
        assert.match(reusedInitJson.data.ticketGraphId, /^tg_[0-9a-f]{24}$/u);
        assert.notEqual(
          reusedInitJson.data.ticketGraphId,
          initJson.data.ticketGraphId,
        );
        assert.deepStrictEqual(reusedInitJson.data.completedStatuses, ["done"]);
        assert.equal(reusedInitJson.data.historyRecorded, true);
        assert.equal(
          readFileSync(path.join(copyFork, "issues", "02.md"), "utf8"),
          forkOrigT2Raw,
        );

        // Subsequent write on copyFork goes exclusively to the new graph ID.
        const forkStatusRes = await runSourceCliCommand({
          args: ["tickets", "status", "01", "--status", "done"],
          cwd: copyFork,
          env: envCtx.env,
        });
        assert.equal(forkStatusRes.exitCode, 0, forkStatusRes.stderr);

        const forkHistText = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--config",
            path.join(copyFork, "star-tickets.json"),
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(forkHistText.exitCode, 0, forkHistText.stderr);
        assert.equal(
          forkHistText.stdout.includes("PreviousTicketGraph"),
          false,
        );
        assert.equal(forkHistText.stdout.includes("Manifest: empty"), false);

        const afterForkOrigHistory = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph-id",
            initJson.data.ticketGraphId,
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(afterForkOrigHistory.stdout, origAHistory.stdout);

        // Editor edit on copyA must not auto-collect on pure queries.
        const editedBodyA =
          '---\nid: "01"\nstatus: "in-progress"\nblocked_by: []\n---\n\n# One\n\nEditor change before sync.\n';
        writeFileSync(t1A, editedBodyA, "utf8");
        const countBefore = parseJson<{ readonly items: readonly unknown[] }>(
          (
            await runSourceCliCommand({
              args: ["tickets", "history", "--replica", copyA],
              cwd: copyA,
              env: envCtx.env,
            })
          ).stdout,
        ).data.items.length;
        await runSourceCliCommand({
          args: ["tickets", "list"],
          cwd: copyA,
          env: envCtx.env,
        });
        await runSourceCliCommand({
          args: ["tickets", "show", "01"],
          cwd: copyA,
          env: envCtx.env,
        });
        await runSourceCliCommand({
          args: ["tickets", "check"],
          cwd: copyA,
          env: envCtx.env,
        });
        const countAfter = parseJson<{ readonly items: readonly unknown[] }>(
          (
            await runSourceCliCommand({
              args: ["tickets", "history", "--replica", copyA],
              cwd: copyA,
              env: envCtx.env,
            })
          ).stdout,
        ).data.items.length;
        assert.equal(countAfter, countBefore);

        // Complete sync on copyA captures both 01 and 02.
        const sync1Res = await runSourceCliCommand({
          args: [
            "tickets",
            "sync",
            "--config",
            path.join(copyA, "star-tickets.json"),
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sync1Res.exitCode, 0, sync1Res.stderr);
        const sync1Json = parseJson<{
          readonly complete: boolean;
          readonly completeness: string;
          readonly observationId?: string;
          readonly factId?: string;
          readonly observedAt: string;
          readonly ticketIds: readonly string[];
          readonly manifestTicketIds?: readonly string[];
          readonly gaps: readonly unknown[];
        }>(sync1Res.stdout);
        assert.equal(sync1Json.data.complete, true);
        assert.equal(sync1Json.data.completeness, "complete");
        assert.deepStrictEqual(sync1Json.data.manifestTicketIds, ["01", "02"]);
        assert.deepStrictEqual(sync1Json.data.gaps, []);

        // Delete 02 on copyA and sync again: confirms copyA lacks 02, copyB unaffected.
        rmSync(path.join(copyA, "issues", "02.md"));
        await new Promise((resolve) => setTimeout(resolve, 10));
        const sync2Res = await runSourceCliCommand({
          args: [
            "tickets",
            "sync",
            "--config",
            path.join(copyA, "star-tickets.json"),
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(sync2Res.exitCode, 0, sync2Res.stderr);
        assert.equal(sync2Res.stdout.includes("Completeness: complete"), true);
        assert.equal(sync2Res.stdout.includes("Manifest: 01"), true);

        const syncBRes = await runSourceCliCommand({
          args: [
            "tickets",
            "sync",
            "--config",
            path.join(copyB, "star-tickets.json"),
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(syncBRes.exitCode, 0, syncBRes.stderr);
        const syncBJson = parseJson<{
          readonly manifestTicketIds?: readonly string[];
        }>(syncBRes.stdout);
        assert.deepStrictEqual(syncBJson.data.manifestTicketIds, ["01", "02"]);

        // Real EACCES unreadable file and directory via uid 65534 -> incomplete sync with gaps and no manifestTicketIds.
        const unreadableFile = path.join(copyA, "issues", "03.md");
        const unreadableDir = path.join(copyA, "issues", "restricted");
        writeFileSync(
          unreadableFile,
          '---\nid: "03"\nstatus: "open"\n---\n\n# Secret\n',
          "utf8",
        );
        mkdirSync(unreadableDir, { recursive: true });
        writeFileSync(
          path.join(unreadableDir, "04.md"),
          '---\nid: "04"\nstatus: "open"\n---\n\n# Restricted\n',
          "utf8",
        );
        const isRoot =
          typeof process.getuid === "function" && process.getuid() === 0;
        const dbPath = path.join(envCtx.stateDir, "tickets.sqlite");
        chmodSync(envCtx.rootDir, 0o755);
        chmodSync(envCtx.repoDir, 0o755);
        chmodSync(copyA, 0o755);
        chmodSync(path.join(copyA, "issues"), 0o755);
        chmodSync(envCtx.stateDir, 0o755);
        chmodSync(unreadableFile, 0o000);
        chmodSync(unreadableDir, 0o000);
        if (isRoot) {
          chownSync(envCtx.stateDir, 65534, 65534);
          if (existsSync(dbPath)) {
            chownSync(dbPath, 65534, 65534);
          }
          for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
            if (existsSync(sidecar)) {
              chownSync(sidecar, 65534, 65534);
            }
          }
        }
        let incompleteStdout = "";
        try {
          incompleteStdout = execFileSync(
            process.execPath,
            [
              "--disable-warning=ExperimentalWarning",
              "--conditions=source",
              STAR_CLI_ENTRY,
              "tickets",
              "sync",
              "--config",
              path.join(copyA, "star-tickets.json"),
            ],
            {
              cwd: envCtx.repoDir,
              env: envCtx.env,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              ...(isRoot ? { uid: 65534, gid: 65534 } : {}),
            },
          );
        } finally {
          chmodSync(unreadableFile, 0o644);
          chmodSync(unreadableDir, 0o755);
          if (isRoot) {
            chownSync(envCtx.stateDir, 0, 0);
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
        const incompleteJson = parseJson<{
          readonly complete: boolean;
          readonly completeness: string;
          readonly ticketIds: readonly string[];
          readonly manifestTicketIds?: readonly string[];
          readonly gaps: ReadonlyArray<{
            readonly code: string;
            readonly filePath?: string;
          }>;
        }>(incompleteStdout);
        assert.equal(incompleteJson.data.complete, false);
        assert.equal(incompleteJson.data.completeness, "incomplete");
        assert.equal(incompleteJson.data.manifestTicketIds, undefined);
        assert.deepStrictEqual(incompleteJson.data.ticketIds, ["01"]);
        assert.equal(
          incompleteJson.data.gaps.some(
            (gap) =>
              gap.code === "TICKET_STORAGE_ERROR" &&
              gap.filePath === unreadableFile,
          ),
          true,
        );
        assert.equal(
          incompleteJson.data.gaps.some(
            (gap) =>
              gap.code === "TICKET_STORAGE_ERROR" &&
              gap.filePath === unreadableDir,
          ),
          true,
        );

        // Compare partial, complete, and incomplete observations side-by-side in history.
        const copyAHistory = parseJson<{
          readonly items: ReadonlyArray<{
            readonly operation: string;
            readonly completeness: string;
            readonly details?: {
              readonly manifestTicketIds?: readonly string[];
            };
          }>;
        }>(
          (
            await runSourceCliCommand({
              args: [
                "tickets",
                "history",
                "--graph-id",
                initJson.data.ticketGraphId,
                "--replica",
                copyA,
              ],
              cwd: envCtx.repoDir,
              env: envCtx.env,
            })
          ).stdout,
        );
        const partialObs = copyAHistory.data.items.find(
          (obs) => obs.operation === "status",
        );
        const completeObs = copyAHistory.data.items.find(
          (obs) => obs.operation === "sync" && obs.completeness === "complete",
        );
        const incompleteObs = copyAHistory.data.items.find(
          (obs) =>
            obs.operation === "sync" && obs.completeness === "incomplete",
        );
        assert.equal(partialObs?.completeness, "partial");
        assert.equal(partialObs?.details?.manifestTicketIds, undefined);
        assert.deepStrictEqual(completeObs?.details?.manifestTicketIds, ["01"]);
        assert.equal(incompleteObs?.details?.manifestTicketIds, undefined);

        // Text history clearly renders gap file path and manifest absence for incomplete sync.
        const copyAHistoryText = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph-id",
            initJson.data.ticketGraphId,
            "--replica",
            copyA,
            "--output",
            "text",
          ],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(copyAHistoryText.exitCode, 0, copyAHistoryText.stderr);
        assert.equal(
          copyAHistoryText.stdout.includes("completeness=partial"),
          true,
        );
        assert.equal(
          copyAHistoryText.stdout.includes("completeness=complete"),
          true,
        );
        assert.equal(
          copyAHistoryText.stdout.includes("completeness=incomplete"),
          true,
        );
        assert.equal(copyAHistoryText.stdout.includes(unreadableFile), true);

        // Pure local operation must never create daemon files, node config, or Hub config.
        assert.deepStrictEqual(readdirSync(envCtx.stateDir), [
          "tickets.sqlite",
        ]);
        assert.equal(existsSync(envCtx.socketPath), false);
      });
    },
  );
});
