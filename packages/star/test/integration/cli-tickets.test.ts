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

import { createStarTicketsClient } from "../../src/tickets/index.ts";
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
          readonly children?: ReadonlyArray<{ readonly name?: string }>;
        };
        const names = (dir.children ?? [])
          .map((entry) => entry.name)
          .filter((name): name is string => typeof name === "string")
          .toSorted();
        assert.deepStrictEqual(names, [...subcommands].toSorted());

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
    "alternates hand-authored Markdown, CLI list/status/check, and SDK read-back purely locally without daemon, harnesses, or Hub",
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

        const issuesDir = path.join(envCtx.repoDir, "issues");
        mkdirSync(issuesDir, { recursive: true });
        const pathZeroOne = path.join(issuesDir, "01.md");
        const pathOne = path.join(issuesDir, "1.md");
        const origZeroOne =
          '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# SDK Ticket\n\nMissing ref: /no/such/file.md\nURL: https://example.invalid/doc\nCommit: abcdef0123456789abcdef0123456789abcdef01\n';
        writeFileSync(pathZeroOne, origZeroOne, "utf8");
        writeFileSync(
          pathOne,
          '---\nid: "1"\nstatus: "resolved"\nblocked_by: ["01"]\n---\n\n# CLI Ticket One\n\nExact body.\n',
          "utf8",
        );

        const sdk = createStarTicketsClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        const initialList = await sdk.listTickets();
        assert.deepStrictEqual(
          initialList.items.map((item) => item.id),
          ["01", "1"],
        );
        const oneSummary = initialList.items.find((item) => item.id === "1");
        assert.equal(oneSummary?.completed, true);
        assert.deepStrictEqual(oneSummary?.blockedBy, ["01"]);

        // Move and edit ticket 01 directly like an editor, then locate via CLI list and read from disk.
        const movedDir = path.join(issuesDir, "sub");
        mkdirSync(movedDir, { recursive: true });
        const movedPath = path.join(movedDir, "renamed-01.md");
        renameSync(pathZeroOne, movedPath);
        const edited = origZeroOne.replace(
          "# SDK Ticket",
          "# Edited Ticket Title",
        );
        writeFileSync(movedPath, edited, "utf8");
        const mtimeBefore = statSync(movedPath).mtimeMs;

        const listRes = await runSourceCliCommand({
          args: ["tickets", "list"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(listRes.exitCode, 0, listRes.stderr);
        const listed = parseJson<{
          readonly items: ReadonlyArray<{
            readonly id: string;
            readonly title?: string;
            readonly filePath: string;
          }>;
        }>(listRes.stdout).data.items;
        const listedZeroOne = listed.find((item) => item.id === "01");
        assert.ok(listedZeroOne !== undefined);
        assert.equal(listedZeroOne.title, "Edited Ticket Title");
        assert.equal(listedZeroOne.filePath, movedPath);
        const diskBody = readFileSync(listedZeroOne.filePath, "utf8");
        assert.equal(diskBody.includes("/no/such/file.md"), true);
        assert.equal(diskBody.includes("https://example.invalid/doc"), true);
        assert.equal(
          diskBody.includes("abcdef0123456789abcdef0123456789abcdef01"),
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
        assert.equal(listTextRes.stdout.includes(movedPath), true);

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
        const sdk = createStarTicketsClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        await sdk.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        const setupIssuesDir = path.join(envCtx.repoDir, "issues");
        mkdirSync(setupIssuesDir, { recursive: true });
        writeFileSync(
          path.join(setupIssuesDir, "A.md"),
          '---\nid: "A"\nstatus: "open"\nblocked_by: []\n---\n\n# A\n',
          "utf8",
        );
        writeFileSync(
          path.join(setupIssuesDir, "B.md"),
          '---\nid: "B"\nstatus: "open"\nblocked_by: ["A"]\n---\n\n# B\n',
          "utf8",
        );
        writeFileSync(
          path.join(setupIssuesDir, "C.md"),
          '---\nid: "C"\nstatus: "in-progress"\nblocked_by: ["B"]\n---\n\n# C\n',
          "utf8",
        );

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

        const listAfterCompleteB = await runSourceCliCommand({
          args: ["tickets", "list"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(listAfterCompleteB.exitCode, 0, listAfterCompleteB.stderr);
        const ticketCAfterCompleteB = parseJson<{
          readonly items: ReadonlyArray<{
            readonly id: string;
            readonly completed: boolean;
            readonly blockedBy: readonly string[];
            readonly unfinishedDirectPrerequisites: readonly string[];
          }>;
        }>(listAfterCompleteB.stdout).data.items.find(
          (item) => item.id === "C",
        );
        assert.equal(ticketCAfterCompleteB?.completed, false);
        assert.deepStrictEqual(ticketCAfterCompleteB?.blockedBy, ["B"]);
        assert.deepStrictEqual(
          ticketCAfterCompleteB?.unfinishedDirectPrerequisites,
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
        const cBlocked = (
          await sdk.listTickets({ filter: "blocked" })
        ).items.find((item) => item.id === "C");
        assert.deepStrictEqual(cBlocked?.unfinishedDirectPrerequisites, ["B"]);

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
              readonly statusAfter: string;
            }>;
          }>(multiStatus.stdout).data.items.map((item) => [
            item.ticketId,
            item.statusAfter,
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
        writeFileSync(
          path.join(setupIssuesDir, "15.md"),
          '---\nid: "15"\nstatus: "open"\nblocked_by: []\n---\n\n# 15\n',
          "utf8",
        );
        writeFileSync(
          path.join(setupIssuesDir, "16.md"),
          '---\nid: "16"\nstatus: "open"\nblocked_by: []\n---\n\n# 16\n',
          "utf8",
        );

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
          readonly blockedByBefore: readonly string[];
          readonly blockedByAfter: readonly string[];
          readonly fileWritten: boolean;
          readonly fileState: string;
        }>(setDepsRes.stdout).data;
        assert.deepStrictEqual(setDepsJson.blockedByAfter, ["16"]);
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
          (await sdk.listTickets()).items.find((item) => item.id === "15")
            ?.blockedBy,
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

        const projectIssuesDir = path.join(projectDir, "issues");
        mkdirSync(projectIssuesDir, { recursive: true });
        const path01 = path.join(projectIssuesDir, "01.md");
        const path02 = path.join(projectIssuesDir, "02.md");
        writeFileSync(
          path01,
          '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 01\n\nInitial body 01.\n',
          "utf8",
        );
        writeFileSync(
          path02,
          '---\nid: "02"\nstatus: "open"\nblocked_by: []\n---\n\n# Ticket 02\n\nInitial body 02.\n',
          "utf8",
        );

        const syncInitial = await runSourceCliCommand({
          args: ["tickets", "sync"],
          cwd: projectDir,
          env: envWithSecrets,
        });
        assert.equal(syncInitial.exitCode, 0, syncInitial.stderr);
        assert.equal(syncInitial.stderr, "");

        // Edit 01 directly like an editor before referencing it from 02's deps.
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

        const movedSdk = createStarTicketsClient({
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

        // Mutually exclusive --config and --graph must exit 2.
        const bothFlags = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--config",
            "star-tickets.json",
            "--graph",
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
          readonly items: ReadonlyArray<{ readonly factId: string }>;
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
          readonly items: ReadonlyArray<{ readonly factId: string }>;
        }>(page2Res.stdout).data;
        assert.deepStrictEqual(
          [...page1.items, ...page2.items].map((obs) => obs.factId),
          sdkHistData.items.slice(0, 4).map((obs) => obs.factId),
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

        // Delete original worktree completely; --graph still returns full history in original stateDir.
        rmSync(movedDir, { recursive: true, force: true });
        const afterDelete = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph",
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
          ["status", "deps", "sync"],
        );

        const afterDeleteText = await runSourceCliCommand({
          args: [
            "tickets",
            "history",
            "--graph",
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
        writeFileSync(
          path.join(copiedDir, "issues", "09.md"),
          '---\nid: "09"\nstatus: "open"\nblocked_by: []\n---\n\n# Gap ticket\n',
          "utf8",
        );
        const gapWriteRes = await runSourceCliCommand({
          args: [
            "tickets",
            "status",
            "09",
            "--status",
            "in-progress",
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
        assert.equal(
          readFileSync(
            path.join(copiedDir, "issues", "09.md"),
            "utf8",
          ).includes('status: "in-progress"'),
          true,
        );

        const corruptHistRes = await runSourceCliCommand({
          args: ["tickets", "history", "--graph", graphId],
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
    "reports per-ticket written/failed/not_attempted and error via star tickets status on mid-execution write failure",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const sdk = createStarTicketsClient({
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        await sdk.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["resolved"],
        });
        const issuesDir = path.join(envCtx.repoDir, "issues");
        mkdirSync(issuesDir, { recursive: true });
        const writeTicket = (id: string, status: string, body: string) => {
          const filePath = path.join(issuesDir, `${id}.md`);
          writeFileSync(
            filePath,
            `---\nid: ${JSON.stringify(id)}\nstatus: ${JSON.stringify(status)}\nblocked_by: []\n---\n\n${body}`,
            "utf8",
          );
          return { ticket: { filePath } };
        };
        const s0 = writeTicket("00", "resolved", "# S0\n");
        const s1 = writeTicket("01", "open", "# S1\n");
        const s2 = writeTicket("02", "open", "# S2\n");
        const s3 = writeTicket("03", "open", "# S3\n");
        const s4 = writeTicket("04", "open", "# S4\n");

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
        const precheckStruct = await runSourceCliCommand({
          args: ["tickets", "status", "01", "99", "--status", "resolved"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(precheckStruct.exitCode, 1);
        const precheckErr = parseJson<{
          readonly code: string;
          readonly recommendedAction?: string;
        }>(precheckStruct.stderr);
        assert.equal(precheckErr.data.code, "TICKET_NOT_FOUND");
        assert.match(
          precheckErr.data.recommendedAction ?? "",
          /star tickets list/u,
        );
        assert.equal(
          precheckRes.stderr.includes(
            `Next: ${precheckErr.data.recommendedAction}`,
          ),
          true,
        );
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
            readonly statusBefore: string;
            readonly statusAfter: string;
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
            statusBefore: item.statusBefore,
            statusAfter: item.statusAfter,
            fileWritten: item.fileWritten,
            fileState: item.fileState,
            historyState: item.historyState,
            errorCode: item.error?.code,
          })),
          [
            {
              ticketId: "00",
              statusBefore: "resolved",
              statusAfter: "resolved",
              fileWritten: false,
              fileState: "unchanged",
              historyState: "recorded",
              errorCode: undefined,
            },
            {
              ticketId: "04",
              statusBefore: "open",
              statusAfter: "resolved",
              fileWritten: true,
              fileState: "written",
              historyState: "recorded",
              errorCode: undefined,
            },
            {
              ticketId: "02",
              statusBefore: "open",
              statusAfter: "resolved",
              fileWritten: false,
              fileState: "failed",
              historyState: "recorded",
              errorCode: "TICKET_STORAGE_ERROR",
            },
            {
              ticketId: "03",
              statusBefore: "open",
              statusAfter: "resolved",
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
        const statusesById = new Map(
          (await sdk.listTickets()).items.map((item) => [item.id, item.status]),
        );
        assert.equal(statusesById.get("00"), "resolved");
        assert.equal(statusesById.get("01"), "resolved");
        assert.equal(statusesById.get("02"), "resolved");
        assert.equal(statusesById.get("03"), "resolved");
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

        const copyAIssues = path.join(copyA, "issues");
        mkdirSync(copyAIssues, { recursive: true });
        writeFileSync(
          path.join(copyAIssues, "01.md"),
          '---\nid: "01"\nstatus: "open"\nblocked_by: []\n---\n\n# One\n\nInitial 01.\n',
          "utf8",
        );
        writeFileSync(
          path.join(copyAIssues, "02.md"),
          '---\nid: "02"\nstatus: "open"\nblocked_by: ["01"]\n---\n\n# Two\n\nDepends on 01.\n',
          "utf8",
        );
        const initialSyncRes = await runSourceCliCommand({
          args: ["tickets", "sync"],
          cwd: copyA,
          env: envCtx.env,
        });
        assert.equal(initialSyncRes.exitCode, 0, initialSyncRes.stderr);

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
            "--graph",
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
          args: ["tickets", "history", "--graph", initJson.data.ticketGraphId],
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
          args: ["tickets", "history", "--graph", initJson.data.ticketGraphId],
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
          readonly completeness: string;
          readonly factId?: string;
          readonly observedAt: string;
          readonly ticketIds: readonly string[];
          readonly manifestTicketIds?: readonly string[];
          readonly gaps: readonly unknown[];
        }>(sync1Res.stdout);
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
                "--graph",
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
            "--graph",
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

  void it(
    "rejects missing or non-directory ticketsDir across all five operations, reports skipped plain Markdown count on check, and gives clear missing-id errors",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const initRes = await runSourceCliCommand({
          args: ["tickets", "init", "--completed-status", "done"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(initRes.exitCode, 0, initRes.stderr);

        const issuesDir = path.join(envCtx.repoDir, "issues");
        writeFileSync(
          path.join(issuesDir, "01.md"),
          '---\nid: "01"\nstatus: "open"\n---\n\n# Valid\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "README.md"),
          "# Notes without frontmatter\n\nPlain documentation.\n",
          "utf8",
        );

        // Plain Markdown file without frontmatter is skipped safely and counted.
        const checkOk = await runSourceCliCommand({
          args: ["tickets", "check"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(checkOk.exitCode, 0, checkOk.stderr);
        const checkOkJson = parseJson<{
          readonly ok: boolean;
          readonly ticketCount: number;
          readonly skippedMarkdownCount: number;
        }>(checkOk.stdout);
        assert.equal(checkOkJson.data.ok, true);
        assert.equal(checkOkJson.data.ticketCount, 1);
        assert.equal(checkOkJson.data.skippedMarkdownCount, 1);

        const checkOkText = await runSourceCliCommand({
          args: ["tickets", "check", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(checkOkText.exitCode, 0, checkOkText.stderr);
        assert.match(checkOkText.stdout, /skipped=1/u);

        // Missing string `id` in frontmatter with `status` stays read-only and drops "Tickets 2.0" wording.
        const noIdPath = path.join(issuesDir, "no-id.md");
        const noIdContent =
          '---\nstatus: "open"\nblocked_by: []\n---\n\n# Missing ID\n';
        writeFileSync(noIdPath, noIdContent, "utf8");
        const checkNoId = await runSourceCliCommand({
          args: ["tickets", "check"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(checkNoId.exitCode, 1);
        const checkNoIdJson = parseJson<{
          readonly ok: boolean;
          readonly issues: ReadonlyArray<{
            readonly code: string;
            readonly message: string;
          }>;
        }>(checkNoId.stderr);
        const noIdIssue = checkNoIdJson.data.issues.find(
          (issue) => issue.code === "UNSUPPORTED_LEGACY_TICKET_FORMAT",
        );
        assert.ok(noIdIssue !== undefined);
        assert.match(noIdIssue.message, /missing required string field 'id'/iu);
        assert.equal(noIdIssue.message.includes("Tickets 2.0"), false);
        assert.equal(readFileSync(noIdPath, "utf8"), noIdContent);
        rmSync(noIdPath, { force: true });

        // Missing ticketsDir fails loudly across check, list, sync, status, and deps.
        rmSync(issuesDir, { recursive: true, force: true });
        const ops: readonly (readonly string[])[] = [
          ["tickets", "check"],
          ["tickets", "list"],
          ["tickets", "sync"],
          ["tickets", "status", "01", "--status", "done"],
          ["tickets", "deps", "01", "--clear"],
        ];
        for (const args of ops) {
          const res = await runSourceCliCommand({
            args: [...args],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            res.exitCode,
            1,
            `Expected ${args.join(" ")} to fail for missing ticketsDir`,
          );
          const err = parseJson<{
            readonly code: string;
            readonly recommendedAction?: string;
          }>(res.stderr);
          assert.equal(err.data.code, "TICKETS_DIR_NOT_FOUND");
          assert.match(
            err.data.recommendedAction ?? "",
            /ticketsDir.*star tickets init/iu,
          );
          assert.doesNotMatch(err.data.recommendedAction ?? "", /star turns/u);
        }

        const missingDirText = await runSourceCliCommand({
          args: ["tickets", "list", "--output", "text"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(missingDirText.exitCode, 1);
        assert.match(missingDirText.stderr, /Next:.*ticketsDir/iu);

        const missingConfigDir = path.join(envCtx.rootDir, "no-ticket-graph");
        mkdirSync(missingConfigDir, { recursive: true });
        const missingConfigStruct = await runSourceCliCommand({
          args: ["tickets", "list"],
          cwd: missingConfigDir,
          env: envCtx.env,
        });
        const missingConfigText = await runSourceCliCommand({
          args: ["tickets", "list", "--output", "text"],
          cwd: missingConfigDir,
          env: envCtx.env,
        });
        assert.equal(missingConfigStruct.exitCode, 1);
        assert.equal(missingConfigText.exitCode, 1);
        const missingConfigErr = parseJson<{
          readonly code: string;
          readonly recommendedAction?: string;
        }>(missingConfigStruct.stderr);
        assert.equal(missingConfigErr.data.code, "GRAPH_CONFIG_NOT_FOUND");
        assert.match(
          missingConfigErr.data.recommendedAction ?? "",
          /star tickets init --completed-status.*--config/u,
        );
        assert.equal(
          missingConfigText.stderr.includes(
            `Next: ${missingConfigErr.data.recommendedAction}`,
          ),
          true,
        );

        // Non-directory ticketsDir fails loudly across check, list, sync, status, and deps.
        writeFileSync(issuesDir, "not a directory\n", "utf8");
        for (const args of ops) {
          const res = await runSourceCliCommand({
            args: [...args],
            cwd: envCtx.repoDir,
            env: envCtx.env,
          });
          assert.equal(
            res.exitCode,
            1,
            `Expected ${args.join(" ")} to fail for non-directory ticketsDir`,
          );
          const err = parseJson<{
            readonly code: string;
            readonly recommendedAction?: string;
          }>(res.stderr);
          assert.equal(err.data.code, "TICKETS_DIR_INVALID");
          assert.match(err.data.recommendedAction ?? "", /ticketsDir/iu);
        }
      });
    },
  );

  void it(
    "uses unified local ticket contracts, rejects legacy --graph-id, and routes createStarTicketsClient through options.socketPath",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const ticketsMod =
          (await import("../../src/tickets/index.ts")) as Record<
            string,
            unknown
          >;
        assert.equal(typeof ticketsMod.createStarTicketsClient, "function");
        assert.equal("createTicketsClient" in ticketsMod, false);

        const http = await import("node:http");
        const receivedRequests: string[] = [];
        const customSocketPath = path.join(envCtx.stateDir, "custom.sock");
        const fakeDaemon = http.createServer((req, res) => {
          receivedRequests.push(`${req.method ?? "GET"} ${req.url ?? "/"}`);
          req.resume();
          res.setHeader("content-type", "application/json");
          if (req.url === "/v1/tickets/resolve-archive") {
            res.end(
              JSON.stringify({
                ok: true,
                archiveMode: "local_only",
              }),
            );
            return;
          }
          res.end(JSON.stringify({ ok: true }));
        });
        await new Promise<void>((resolve, reject) => {
          fakeDaemon.once("error", reject);
          fakeDaemon.listen(customSocketPath, () => resolve());
        });
        t.after(async () => {
          await new Promise<void>((resolve) => {
            fakeDaemon.close(() => resolve());
          });
        });

        const envWithoutSocket = { ...envCtx.env };
        delete envWithoutSocket.STAR_SOCKET_PATH;
        const createFn = ticketsMod.createStarTicketsClient as (opts: {
          readonly cwd: string;
          readonly stateDir: string;
          readonly socketPath: string;
          readonly env: Readonly<Record<string, string | undefined>>;
        }) => {
          initGraph(input: {
            readonly ticketsDir: string;
            readonly completedStatuses: readonly string[];
          }): Promise<{ readonly ticketGraphId: string }>;
          updateTicketStatus(input: {
            readonly ticketIds: readonly string[];
            readonly status: string;
          }): Promise<{
            readonly items: ReadonlyArray<Record<string, unknown>>;
          }>;
          updateTicketDeps(input: {
            readonly ticketId: string;
            readonly blockedBy: readonly string[];
          }): Promise<Record<string, unknown>>;
          syncGraph(): Promise<Record<string, unknown>>;
          listHistory(input: { readonly ticketGraphId: string }): Promise<{
            readonly items: ReadonlyArray<Record<string, unknown>>;
          }>;
        };

        // Write a decoy daemon.endpoint pointing to an unreachable socket so the test proves explicit socketPath wins.
        mkdirSync(envCtx.stateDir, { recursive: true });
        writeFileSync(
          path.join(envCtx.stateDir, "daemon.endpoint"),
          path.join(envCtx.stateDir, "stale.sock"),
          "utf8",
        );

        const sdk = createFn({
          cwd: envCtx.repoDir,
          stateDir: envCtx.stateDir,
          socketPath: customSocketPath,
          env: envWithoutSocket,
        });
        const init = await sdk.initGraph({
          ticketsDir: "issues",
          completedStatuses: ["done"],
        });
        assert.ok(
          receivedRequests.includes("POST /v1/tickets/resolve-archive"),
          `Expected custom socketPath to receive resolve-archive, got: ${JSON.stringify(receivedRequests)}`,
        );

        const issuesDir = path.join(envCtx.repoDir, "issues");
        writeFileSync(
          path.join(issuesDir, "01.md"),
          '---\nid: "01"\nstatus: "open"\n---\n\n# First\n',
          "utf8",
        );
        writeFileSync(
          path.join(issuesDir, "02.md"),
          '---\nid: "02"\nstatus: "open"\n---\n\n# Second\n',
          "utf8",
        );

        const statusRes = await sdk.updateTicketStatus({
          ticketIds: ["01"],
          status: "in_progress",
        });
        assert.equal(statusRes.items[0]?.statusBefore, "open");
        assert.equal(statusRes.items[0]?.statusAfter, "in_progress");
        assert.equal("beforeStatus" in (statusRes.items[0] ?? {}), false);
        assert.equal("afterStatus" in (statusRes.items[0] ?? {}), false);

        const depsRes = await sdk.updateTicketDeps({
          ticketId: "02",
          blockedBy: ["01"],
        });
        assert.deepStrictEqual(depsRes.blockedByBefore, []);
        assert.deepStrictEqual(depsRes.blockedByAfter, ["01"]);
        assert.equal("beforeBlockedBy" in depsRes, false);
        assert.equal("afterBlockedBy" in depsRes, false);

        const syncRes = await sdk.syncGraph();
        assert.equal(syncRes.completeness, "complete");
        assert.equal(typeof syncRes.factId, "string");
        assert.match(syncRes.factId as string, /^obs_[0-9a-f]{24}$/u);
        assert.equal("observationId" in syncRes, false);
        assert.equal("complete" in syncRes, false);

        const historyRes = await sdk.listHistory({
          ticketGraphId: init.ticketGraphId,
        });
        assert.ok(historyRes.items.length >= 3);
        for (const obs of historyRes.items) {
          assert.equal(typeof obs.factId, "string");
          assert.match(obs.factId as string, /^obs_[0-9a-f]{24}$/u);
          assert.equal("observationId" in obs, false);
        }

        const cliGraphOk = await runSourceCliCommand({
          args: ["tickets", "history", "--graph", init.ticketGraphId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliGraphOk.exitCode, 0, cliGraphOk.stderr);

        const cliOldFlag = await runSourceCliCommand({
          args: ["tickets", "history", "--graph-id", init.ticketGraphId],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(cliOldFlag.exitCode, 2);
      });
    },
  );

  void it(
    "polishes tickets --help, init/status/history constraints, and queued factId text summaries",
    { timeout: 60_000 },
    async (t) => {
      await withIsolatedTestEnv(t, {}, async (envCtx) => {
        const groupHelp = await runSourceCliCommand({
          args: ["tickets", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(groupHelp.exitCode, 0, groupHelp.stderr);
        assert.equal(groupHelp.stdout.includes("Tickets 2.0"), false);
        assert.equal(
          groupHelp.stdout.includes(
            '---\n      id: "01"\n      status: "open"\n      ---',
          ),
          true,
          `Expected 4-line minimal ticket example in tickets --help:\n${groupHelp.stdout}`,
        );
        const leadingZeroMentions =
          groupHelp.stdout.match(/01`? and `?1`? are distinct/gu) ?? [];
        assert.equal(
          leadingZeroMentions.length,
          1,
          `Expected deduplicated leading-zero note, found ${String(leadingZeroMentions.length)}`,
        );

        const initHelp = await runSourceCliCommand({
          args: ["tickets", "init", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(initHelp.exitCode, 0, initHelp.stderr);
        assert.equal(initHelp.stdout.includes("Specify exactly 1"), false);
        assert.equal(initHelp.stdout.includes("Tickets 2.0"), false);

        const initMissing = await runSourceCliCommand({
          args: ["tickets", "init"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(initMissing.exitCode, 2);
        assert.equal(initMissing.stderr.includes("Specify exactly 1"), false);

        const statusHelp = await runSourceCliCommand({
          args: ["tickets", "status", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusHelp.exitCode, 0, statusHelp.stderr);
        assert.equal(statusHelp.stdout.includes("Specify exactly 1"), false);
        assert.equal(statusHelp.stdout.includes("Tickets 2.0"), false);

        const statusMissing = await runSourceCliCommand({
          args: ["tickets", "status", "01"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(statusMissing.exitCode, 2);
        assert.equal(statusMissing.stderr.includes("Specify exactly 1"), false);

        const historyHelp = await runSourceCliCommand({
          args: ["tickets", "history", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(historyHelp.exitCode, 0, historyHelp.stderr);
        assert.match(historyHelp.stdout, /descending/iu);
        assert.match(historyHelp.stdout, /newest observation first/iu);
        assert.equal(historyHelp.stdout.includes("--graph-id"), false);
        assert.equal(historyHelp.stdout.includes("Tickets 2.0"), false);
      });
    },
  );
});
