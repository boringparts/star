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

        const groupHelp = await runSourceCliCommand({
          args: ["tickets", "--help"],
          cwd: envCtx.repoDir,
          env: envCtx.env,
        });
        assert.equal(groupHelp.exitCode, 0);
        for (const sub of ["init", "create", "show", "list"]) {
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
        for (const sub of ["init", "create", "show", "list"]) {
          assert.equal(
            groupSchema.stdout.includes(`"${sub}"`) || names.includes(sub),
            true,
          );
        }

        for (const sub of ["init", "create", "show", "list"]) {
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
});
