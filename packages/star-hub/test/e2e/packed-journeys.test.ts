import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { z } from "zod";

import { cliCommandIdentity } from "../../src/cli-command-identity.ts";
import { runJourneys } from "./run-journeys.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const expectedPackageName = "@boringparts/star-hub";
const expectedRepository = {
  type: "git",
  url: "git+https://github.com/boringparts/star.git",
  directory: "packages/star-hub",
};

function runExec(
  command: string,
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): string {
  return execFileSync(command, [...args], {
    cwd,
    ...(env !== undefined ? { env } : {}),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function collectFilesRecursive(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results.toSorted();
}

function snapshotTree(rootDir: string): ReadonlyMap<string, string> {
  const snapshot = new Map<string, string>();
  for (const filePath of collectFilesRecursive(rootDir)) {
    snapshot.set(
      path.relative(rootDir, filePath),
      readFileSync(filePath, "utf8"),
    );
  }
  return snapshot;
}

function seedConsumerAgentConfigs(
  homeDir: string,
): ReadonlyMap<string, string> {
  const files: readonly [string, string][] = [
    [".codex/config.toml", 'model = "gpt-5-codex"\n'],
    [".claude/settings.json", '{"theme":"dark"}\n'],
    [".gemini/settings.json", '{"selectedAuthType":"oauth"}\n'],
    [".agents/skills/sentinel/SKILL.md", "# Sentinel Skill\n"],
    [".config/opencode/opencode.json", '{"provider":{}}\n'],
  ];
  for (const [relPath, content] of files) {
    const absPath = path.join(homeDir, relPath);
    mkdirSync(path.dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, "utf8");
  }
  return snapshotTree(homeDir);
}

void test(
  "installs single packed @boringparts/star-hub tarball in an empty consumer directory under Node 24.0.0 and runs Hub query and export journeys",
  { timeout: 180_000 },
  async () => {
    assert.equal(process.versions.node, "24.0.0");

    const sourceManifest = JSON.parse(
      readFileSync(path.join(packageRoot, "package.json"), "utf8"),
    ) as {
      readonly name?: string;
      readonly private?: boolean;
      readonly bin: Readonly<Record<string, string>>;
      readonly version?: string;
    };
    assert.equal(sourceManifest.name, expectedPackageName);
    assert.equal(sourceManifest.private, undefined);
    const identity = cliCommandIdentity(sourceManifest);

    const tempRoot = mkdtempSync(path.join(tmpdir(), "star-hub-dist-test-"));
    try {
      const unpackDir = path.join(tempRoot, "unpacked");
      const consumerDir = path.join(tempRoot, "consumer");
      const consumerHome = path.join(tempRoot, "consumer-home");
      const npmCacheDir = path.join(tempRoot, "npm-cache");
      mkdirSync(unpackDir, { recursive: true });
      mkdirSync(consumerDir, { recursive: true });
      mkdirSync(consumerHome, { recursive: true });
      mkdirSync(npmCacheDir, { recursive: true });

      const initialHomeSnapshot = seedConsumerAgentConfigs(consumerHome);

      const tarballPath = path.join(tempRoot, "star-hub.tgz");
      runExec("pnpm", ["pack", "--out", tarballPath], packageRoot);

      const entries = runExec("tar", ["-tzf", tarballPath], tempRoot)
        .split(/\r?\n/u)
        .filter(Boolean);
      assert.ok(entries.includes("package/dist/cli.js"));
      assert.ok(entries.includes("package/dist/main.js"));
      assert.ok(entries.includes("package/dist/_protocol/index.js"));
      assert.ok(entries.includes("package/package.json"));

      for (const entry of entries) {
        assert.equal(
          entry.startsWith("package/src/"),
          false,
          `Unexpected source entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.startsWith("package/test/"),
          false,
          `Unexpected test entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.includes("node_modules/"),
          false,
          `Unexpected node_modules entry in tarball: ${entry}`,
        );
        assert.equal(
          entry.endsWith(".d.ts") || entry.endsWith(".d.ts.map"),
          false,
          `Pure CLI tarball must not ship declaration files: ${entry}`,
        );
      }

      runExec("tar", ["-xzf", tarballPath, "-C", unpackDir], tempRoot);
      const packedManifest = JSON.parse(
        readFileSync(path.join(unpackDir, "package/package.json"), "utf8"),
      ) as {
        readonly name?: string;
        readonly version?: string;
        readonly private?: boolean;
        readonly license?: string;
        readonly repository?: unknown;
        readonly publishConfig?: unknown;
        readonly exports?: unknown;
        readonly types?: unknown;
        readonly bin?: Readonly<Record<string, string>>;
        readonly engines?: { readonly node?: string };
        readonly dependencies?: Readonly<Record<string, string>>;
        readonly optionalDependencies?: Readonly<Record<string, string>>;
        readonly peerDependencies?: Readonly<Record<string, string>>;
      };
      assert.equal(packedManifest.name, expectedPackageName);
      assert.equal(packedManifest.version, identity.version);
      assert.equal(packedManifest.private, undefined);
      assert.equal(packedManifest.license, "MIT");
      assert.deepStrictEqual(packedManifest.repository, expectedRepository);
      assert.deepStrictEqual(packedManifest.publishConfig, {
        access: "public",
      });
      assert.equal(packedManifest.exports, undefined);
      assert.equal(packedManifest.types, undefined);
      assert.deepStrictEqual(packedManifest.bin, {
        [identity.commandName]: "./dist/cli.js",
      });
      assert.deepStrictEqual(packedManifest.engines, { node: ">=24.0.0" });
      assert.equal(
        packedManifest.dependencies?.["@boringparts/cli-contract"],
        "0.8.0",
      );
      for (const field of [
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
      ] as const) {
        for (const [depName, specifier] of Object.entries(
          packedManifest[field] ?? {},
        )) {
          assert.equal(
            depName.startsWith("@star/"),
            false,
            `Packed ${field} must not contain internal workspace package ${depName}`,
          );
          assert.equal(
            depName === "star" || depName === "@boringparts/star",
            false,
            `Packed ${field} must not depend on node package ${depName}`,
          );
          assert.equal(
            specifier.startsWith("workspace:"),
            false,
            `Packed ${field}.${depName} must not use workspace protocol`,
          );
        }
      }

      // Ensure shipped JavaScript contains no internal @star/* module specifiers.
      for (const distFile of collectFilesRecursive(
        path.join(unpackDir, "package/dist"),
      )) {
        if (!distFile.endsWith(".js")) {
          continue;
        }
        const jsWithoutBlockComments = readFileSync(distFile, "utf8").replace(
          /\/\*[\s\S]*?\*\//gu,
          "",
        );
        assert.equal(
          /@star\/(?:api|protocol|star)/u.test(jsWithoutBlockComments),
          false,
          `Unexpected internal @star/* reference in ${distFile}`,
        );
      }

      if (process.platform !== "win32") {
        const unpackedCliMode = statSync(
          path.join(unpackDir, "package/dist/cli.js"),
        ).mode;
        assert.notEqual(
          unpackedCliMode & 0o111,
          0,
          "dist/cli.js must be executable",
        );
      }

      writeFileSync(
        path.join(consumerDir, "package.json"),
        JSON.stringify({
          name: "isolated-cli-consumer",
          private: true,
          type: "module",
        }),
      );
      runExec(
        "npm",
        [
          "install",
          "--ignore-scripts=false",
          "--no-audit",
          "--no-fund",
          "--prefer-offline",
          tarballPath,
        ],
        consumerDir,
        {
          ...process.env,
          HOME: consumerHome,
          npm_config_cache: npmCacheDir,
        },
      );

      assert.equal(
        existsSync(path.join(consumerDir, "node_modules/@star")),
        false,
        "Standalone @boringparts/star-hub install must not create node_modules/@star",
      );
      assert.equal(
        existsSync(path.join(consumerDir, "node_modules/star")),
        false,
        "Standalone @boringparts/star-hub install must not install star",
      );
      const installedBoringparts = readdirSync(
        path.join(consumerDir, "node_modules/@boringparts"),
      );
      assert.ok(
        installedBoringparts.includes("star-hub"),
        `Expected star-hub in node_modules/@boringparts, got ${installedBoringparts.join(", ")}`,
      );
      assert.equal(
        installedBoringparts.includes("star"),
        false,
        "Standalone @boringparts/star-hub install must not install @boringparts/star",
      );
      assert.equal(
        lstatSync(
          path.join(consumerDir, "node_modules/@boringparts/star-hub"),
        ).isSymbolicLink(),
        false,
        "@boringparts/star-hub must be installed from tarball rather than symlinked",
      );
      const installedCliContractManifest = JSON.parse(
        readFileSync(
          path.join(
            consumerDir,
            "node_modules/@boringparts/cli-contract/package.json",
          ),
          "utf8",
        ),
      ) as { readonly version?: string };
      assert.equal(installedCliContractManifest.version, "0.8.0");
      assert.deepStrictEqual(
        snapshotTree(consumerHome),
        initialHomeSnapshot,
        "Installing @boringparts/star-hub must not modify caller Agent configuration",
      );

      const packedBin = path.join(
        consumerDir,
        "node_modules",
        ".bin",
        identity.commandName,
      );
      assert.ok(
        existsSync(packedBin),
        `Missing installed binary: ${packedBin}`,
      );
      if (process.platform !== "win32") {
        assert.notEqual(
          statSync(packedBin).mode & 0o111,
          0,
          "Installed CLI binary must preserve executable bit",
        );
      }

      // Isolated runtime environment without star daemon, node config, or harnesses.
      const isolatedEnv: Record<string, string> = {
        PATH: `${path.dirname(process.execPath)}${path.delimiter}/usr/bin${path.delimiter}/bin`,
        HOME: consumerHome,
        XDG_CONFIG_HOME: path.join(consumerHome, ".config"),
        XDG_DATA_HOME: path.join(consumerHome, ".local", "share"),
      };

      const versionRes = spawnSync(packedBin, ["--version"], {
        cwd: consumerDir,
        encoding: "utf8",
        env: isolatedEnv,
      });
      assert.equal(versionRes.status, 0, versionRes.stderr);
      assert.equal(
        versionRes.stdout,
        `${identity.commandName} ${identity.version}\n`,
      );
      assert.equal(versionRes.stderr, "");

      const helpRes = spawnSync(packedBin, ["--help"], {
        cwd: consumerDir,
        encoding: "utf8",
        env: isolatedEnv,
      });
      assert.equal(helpRes.status, 0, helpRes.stderr);
      assert.equal(helpRes.stderr, "");
      for (const cmd of [
        "nodes",
        "node",
        "models",
        "quotas",
        "sessions",
        "turns",
        "session",
        "session-history",
        "turn",
        "turn-history",
        "execution-events",
        "dispatched",
        "ledger",
        "logs",
        "tools",
        "tool",
        "tool-history",
        "ticket-changes",
        "entry",
        "attachment",
        "diagnostics",
        "export",
        "tickets",
      ]) {
        assert.ok(
          helpRes.stdout.includes(cmd),
          `Missing ${cmd} in packed --help`,
        );
      }

      const schemaRes = spawnSync(packedBin, ["--schema"], {
        cwd: consumerDir,
        encoding: "utf8",
        env: isolatedEnv,
      });
      assert.equal(schemaRes.status, 0, schemaRes.stderr);
      assert.equal(schemaRes.stderr, "");
      const schemaDoc: unknown = JSON.parse(schemaRes.stdout);
      if (
        typeof schemaDoc !== "object" ||
        schemaDoc === null ||
        Array.isArray(schemaDoc) ||
        !("schemaVersion" in schemaDoc) ||
        !("kind" in schemaDoc) ||
        !("children" in schemaDoc)
      ) {
        assert.fail("Expected JSON object from --schema");
      }
      assert.equal(schemaDoc.schemaVersion, "7");
      assert.equal(schemaDoc.kind, "directory");
      assert.ok(Array.isArray(schemaDoc.children));
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "quotas",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "logs",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "sessions",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "name" in c &&
            c.name === "session-history",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "turns",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "name" in c &&
            c.name === "turn-history",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "logs",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "toolHistory" &&
            "name" in c &&
            c.name === "tool-history",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "executionEvents" &&
            "name" in c &&
            c.name === "execution-events",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "ticketChanges" &&
            "name" in c &&
            c.name === "ticket-changes",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "dispatched" &&
            "name" in c &&
            c.name === "dispatched",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "export",
        ),
      );
      assert.ok(
        schemaDoc.children.some(
          (c) =>
            typeof c === "object" &&
            c !== null &&
            "command" in c &&
            c.command === "tickets",
        ),
      );

      const passed = await runJourneys({
        mode: "packed",
        packedBin,
        baseEnv: isolatedEnv,
      });
      assert.deepStrictEqual(passed, ["packed:hub-queries-and-export:passed"]);

      // Packed binary contract & help alignment checks in isolated consumer environment.
      const packedRootHelp = runExec(packedBin, ["--help"], consumerDir);
      assert.match(packedRootHelp, /\nNotes\n/u);
      assert.match(packedRootHelp, /STAR_HUB_READ_URL/u);
      assert.match(packedRootHelp, /STAR_HUB_READ_TOKEN/u);
      assert.match(packedRootHelp, /STAR_MANAGED/u);
      assert.match(packedRootHelp, /local_only/u);

      const packedSessionsHelp = runExec(
        packedBin,
        ["sessions", "--help"],
        consumerDir,
      );
      assert.match(packedSessionsHelp, /--cursor <nextCursor>/u);
      assert.match(packedSessionsHelp, /1000/u);
      assert.match(packedSessionsHelp, /\nExamples\n/u);

      const packedSessionHelp = runExec(
        packedBin,
        ["session", "--help"],
        consumerDir,
      );
      assert.equal(packedSessionHelp.includes("--cursor"), false);
      assert.equal(packedSessionHelp.includes("--limit"), false);
      assert.equal(packedSessionHelp.includes("nextTranscriptCursor"), false);
      assert.match(packedSessionHelp, /star-hub session-history/u);
      assert.match(packedSessionHelp, /star-hub transcript/u);

      const packedSessionHistoryHelp = runExec(
        packedBin,
        ["session-history", "--help"],
        consumerDir,
      );
      assert.match(packedSessionHistoryHelp, /--cursor <nextCursor>/u);
      assert.match(packedSessionHistoryHelp, /worktree_reclamation/u);

      const packedSessionHistorySchema = runExec(
        packedBin,
        ["session-history", "--schema=input"],
        consumerDir,
      );
      assert.match(packedSessionHistorySchema, /sessionId/u);

      const packedTurnHelp = runExec(
        packedBin,
        ["turn", "--help"],
        consumerDir,
      );
      assert.equal(packedTurnHelp.includes("--cursor"), false);
      assert.equal(packedTurnHelp.includes("--limit"), false);
      assert.equal(packedTurnHelp.includes("nextTranscriptCursor"), false);
      assert.match(packedTurnHelp, /star-hub turn-history/u);
      assert.match(packedTurnHelp, /star-hub transcript/u);

      const packedTurnHistoryHelp = runExec(
        packedBin,
        ["turn-history", "--help"],
        consumerDir,
      );
      assert.match(packedTurnHistoryHelp, /--cursor <nextCursor>/u);
      assert.match(packedTurnHistoryHelp, /--limit <n>/u);
      assert.match(packedTurnHistoryHelp, /1000/u);
      assert.match(packedTurnHistoryHelp, /unconfirmed node-local/u);

      const packedTurnHistorySchemaRaw: unknown = JSON.parse(
        runExec(packedBin, ["turn-history", "--schema"], consumerDir),
      );
      const packedTurnHistorySchema = z
        .object({
          examples: z.array(z.unknown()),
          command: z.string(),
          name: z.string(),
        })
        .parse(packedTurnHistorySchemaRaw);
      assert.equal(packedTurnHistorySchema.command, "turnHistory");
      assert.equal(packedTurnHistorySchema.name, "turn-history");
      assert.ok(packedTurnHistorySchema.examples.length >= 1);

      const rejectedSessionLimit = spawnSync(
        packedBin,
        ["session", "ses_1", "--limit", "10"],
        {
          cwd: consumerDir,
          encoding: "utf8",
          env: isolatedEnv,
        },
      );
      assert.equal(rejectedSessionLimit.status, 2);
      assert.equal(rejectedSessionLimit.stdout, "");

      const rejectedTurnCursor = spawnSync(
        packedBin,
        ["turn", "trn_1", "--cursor", "0"],
        {
          cwd: consumerDir,
          encoding: "utf8",
          env: isolatedEnv,
        },
      );
      assert.equal(rejectedTurnCursor.status, 2);
      assert.equal(rejectedTurnCursor.stdout, "");

      const packedExportHelp = runExec(
        packedBin,
        ["export", "--help"],
        consumerDir,
      );
      assert.match(packedExportHelp, /\[--strict\] \(default: false\)/u);
      assert.match(packedExportHelp, /observedAt/u);
      assert.match(packedExportHelp, /recordsCount: 0/u);
      assert.match(packedExportHelp, /\nExamples\n/u);

      const packedToolHistoryHelp = runExec(
        packedBin,
        ["tool-history", "--help"],
        consumerDir,
      );
      assert.match(packedToolHistoryHelp, /--cursor <nextCursor>/u);
      assert.match(packedToolHistoryHelp, /--limit <n>/u);
      assert.match(packedToolHistoryHelp, /TOOL_CALL_TURN_MISMATCH/u);
      assert.match(packedToolHistoryHelp, /\nExamples\n/u);

      const packedToolHistorySchemaRaw: unknown = JSON.parse(
        runExec(packedBin, ["tool-history", "--schema"], consumerDir),
      );
      const packedToolHistorySchema = z
        .object({
          schemaVersion: z.literal("7"),
          outputs: z.object({
            default: z.literal("structured"),
            modes: z.object({
              structured: z.unknown(),
              text: z.unknown(),
            }),
          }),
        })
        .parse(packedToolHistorySchemaRaw);
      assert.equal(packedToolHistorySchema.schemaVersion, "7");

      const packedTicketChangesHelp = runExec(
        packedBin,
        ["ticket-changes", "--help"],
        consumerDir,
      );
      assert.match(packedTicketChangesHelp, /--include-content/u);
      assert.match(packedTicketChangesHelp, /--cursor <nextCursor>/u);
      assert.match(packedTicketChangesHelp, /dispatchOrigin/u);
      assert.match(packedTicketChangesHelp, /\nExamples\n/u);

      const packedTicketChangesSchemaRaw: unknown = JSON.parse(
        runExec(packedBin, ["ticket-changes", "--schema"], consumerDir),
      );
      const packedTicketChangesSchema = z
        .object({
          command: z.literal("ticketChanges"),
          name: z.literal("ticket-changes"),
          examples: z.array(z.unknown()),
        })
        .parse(packedTicketChangesSchemaRaw);
      assert.ok(packedTicketChangesSchema.examples.length >= 1);

      const packedDispatchedHelp = runExec(
        packedBin,
        ["dispatched", "--help"],
        consumerDir,
      );
      assert.match(packedDispatchedHelp, /--cursor <nextCursor>/u);
      assert.match(packedDispatchedHelp, /--limit <n>/u);
      assert.match(packedDispatchedHelp, /childArchived/u);
      assert.match(packedDispatchedHelp, /\nExamples\n/u);

      const packedDispatchedSchemaRaw: unknown = JSON.parse(
        runExec(packedBin, ["dispatched", "--schema"], consumerDir),
      );
      const packedDispatchedSchema = z
        .object({
          command: z.literal("dispatched"),
          name: z.literal("dispatched"),
          examples: z.array(z.unknown()),
          schemaVersion: z.literal("7"),
        })
        .parse(packedDispatchedSchemaRaw);
      assert.ok(packedDispatchedSchema.examples.length >= 1);

      const packedExportInputRaw: unknown = JSON.parse(
        runExec(packedBin, ["export", "--schema=input"], consumerDir),
      );
      const packedExportInput = z
        .object({
          fields: z.array(
            z.object({
              key: z.string(),
              default: z.unknown().optional(),
            }),
          ),
        })
        .parse(packedExportInputRaw);
      assert.equal(
        packedExportInput.fields.find((f) => f.key === "strict")?.default,
        false,
      );

      const packedExportSummaryRaw: unknown = JSON.parse(
        runExec(packedBin, ["export", "--schema"], consumerDir),
      );
      const packedExportSummary = z
        .object({ examples: z.array(z.unknown()) })
        .parse(packedExportSummaryRaw);
      assert.ok(packedExportSummary.examples.length >= 1);

      const packedTicketsExportHelp = runExec(
        packedBin,
        ["tickets", "export", "--help"],
        consumerDir,
      );
      assert.match(packedTicketsExportHelp, /--out <dir>/u);
      assert.match(packedTicketsExportHelp, /--graph <ticketGraphId>/u);
      assert.match(packedTicketsExportHelp, /\[--strict\] \(default: false\)/u);
      assert.match(packedTicketsExportHelp, /archive\.jsonl/u);

      const packedTicketsExportSchemaRaw: unknown = JSON.parse(
        runExec(packedBin, ["tickets", "export", "--schema"], consumerDir),
      );
      const packedTicketsExportSchema = z
        .object({
          schemaVersion: z.literal("7"),
          command: z.literal("ticketsExport"),
          name: z.literal("export"),
          examples: z.array(z.unknown()),
        })
        .parse(packedTicketsExportSchemaRaw);
      assert.ok(packedTicketsExportSchema.examples.length >= 1);

      // Artifact-level X-Star-Archive-Protocol v2 guard: reject legacy/headerless responses without writing files,
      // and distinguish valid v2 404 (NOT_FOUND) across different component versions.
      let compatMode:
        | "headerless_404"
        | "v1_export"
        | "v1_attachment"
        | "v2_404" = "headerless_404";
      const compatServer = http.createServer((req, res) => {
        const reqPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
        if (compatMode === "headerless_404") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(
            JSON.stringify({ code: "NODE_NOT_FOUND", message: "Not found" }),
          );
          return;
        }
        if (
          compatMode === "v1_export" &&
          reqPath === "/api/v2/export/execution"
        ) {
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            "x-star-archive-protocol": "1",
          });
          res.end('{"shouldNot":"write"}\n');
          return;
        }
        if (
          compatMode === "v1_export" &&
          reqPath === "/api/v2/export/tickets"
        ) {
          res.writeHead(200, {
            "content-type": "application/x-ndjson",
            "x-star-archive-protocol": "1",
          });
          res.end('{"shouldNot":"write"}\n');
          return;
        }
        if (
          compatMode === "v1_attachment" &&
          reqPath.startsWith("/api/v2/attachments/")
        ) {
          res.writeHead(200, {
            "content-type": "application/octet-stream",
            "x-star-archive-protocol": "1",
          });
          res.end(Buffer.from("do-not-overwrite", "utf8"));
          return;
        }
        res.writeHead(404, {
          "content-type": "application/json",
          "x-star-archive-protocol": "2",
          "x-star-hub-version": "9.9.9",
        });
        res.end(
          JSON.stringify({
            code: "NODE_NOT_FOUND",
            message: "Node 'node_absent' not found.",
          }),
        );
      });
      await new Promise<void>((resolve) =>
        compatServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = compatServer.address();
        assert.ok(addr !== null && typeof addr !== "string");
        const compatEnv = {
          ...isolatedEnv,
          STAR_HUB_READ_URL: `http://127.0.0.1:${String(addr.port)}`,
          STAR_HUB_READ_TOKEN: "tok_packed_compat",
        };
        const runPackedAsync = async (
          args: readonly string[],
        ): Promise<{
          readonly status: number | null;
          readonly stdout: string;
          readonly stderr: string;
        }> =>
          await new Promise((resolve, reject) => {
            const child = spawn(packedBin, args, {
              cwd: consumerDir,
              env: compatEnv,
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "";
            let stderr = "";
            child.stdout.setEncoding("utf8");
            child.stderr.setEncoding("utf8");
            child.stdout.on("data", (chunk: string) => {
              stdout += chunk;
            });
            child.stderr.on("data", (chunk: string) => {
              stderr += chunk;
            });
            child.once("error", reject);
            child.once("close", (status) => {
              resolve({ status, stdout, stderr });
            });
          });

        const noHeaderRun = await runPackedAsync(["node", "node_absent"]);
        assert.equal(noHeaderRun.status, 1);
        assert.equal(noHeaderRun.stdout, "");
        const noHeaderErr = JSON.parse(noHeaderRun.stderr) as {
          readonly data: { readonly code: string };
        };
        assert.equal(noHeaderErr.data.code, "PROTOCOL_INCOMPATIBLE");

        compatMode = "v1_export";
        const untouchedV1ExportDir = path.join(consumerDir, "never-v1-export");
        const v1ExportRun = await runPackedAsync([
          "export",
          "--out",
          untouchedV1ExportDir,
        ]);
        assert.equal(v1ExportRun.status, 1);
        assert.equal(existsSync(untouchedV1ExportDir), false);
        assert.equal(
          (
            JSON.parse(v1ExportRun.stderr) as {
              readonly data: { readonly code: string };
            }
          ).data.code,
          "PROTOCOL_INCOMPATIBLE",
        );

        const untouchedV1TicketsExportDir = path.join(
          consumerDir,
          "never-v1-tickets-export",
        );
        const v1TicketsExportRun = await runPackedAsync([
          "tickets",
          "export",
          "--out",
          untouchedV1TicketsExportDir,
        ]);
        assert.equal(v1TicketsExportRun.status, 1);
        assert.equal(existsSync(untouchedV1TicketsExportDir), false);
        assert.equal(
          (
            JSON.parse(v1TicketsExportRun.stderr) as {
              readonly data: { readonly code: string };
            }
          ).data.code,
          "PROTOCOL_INCOMPATIBLE",
        );

        compatMode = "v1_attachment";
        const existingAttFile = path.join(consumerDir, "existing-v1-att.bin");
        writeFileSync(existingAttFile, "preserve-me", "utf8");
        const v1AttRun = await runPackedAsync([
          "attachment",
          "att_v1_1",
          "--out",
          existingAttFile,
        ]);
        assert.equal(v1AttRun.status, 1);
        assert.equal(readFileSync(existingAttFile, "utf8"), "preserve-me");
        assert.equal(
          (
            JSON.parse(v1AttRun.stderr) as {
              readonly data: { readonly code: string };
            }
          ).data.code,
          "PROTOCOL_INCOMPATIBLE",
        );

        compatMode = "v2_404";
        const v2NotFoundRun = await runPackedAsync(["node", "node_absent"]);
        assert.equal(v2NotFoundRun.status, 1);
        const v2NotFoundErr = JSON.parse(v2NotFoundRun.stderr) as {
          readonly variant: string;
          readonly data: { readonly code: string };
        };
        assert.equal(v2NotFoundErr.variant, "notFound");
        assert.equal(v2NotFoundErr.data.code, "NOT_FOUND");
      } finally {
        await new Promise<void>((resolve) => {
          compatServer.close(() => resolve());
          compatServer.closeAllConnections();
        });
      }

      // Artifact-level STAR_MANAGED=1 guard on packed `star-hub`: zero network hits, zero file writes.
      let managedHttpHits = 0;
      const trapServer = http.createServer((_req, res) => {
        managedHttpHits += 1;
        res.writeHead(500);
        res.end();
      });
      await new Promise<void>((resolve) =>
        trapServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const addr = trapServer.address();
        assert.ok(addr !== null && typeof addr !== "string");
        const trapUrl = `http://127.0.0.1:${String(addr.port)}`;
        const untouchedExportDir = path.join(consumerDir, "never-hub-export");
        for (const args of [
          ["--help"],
          ["--version"],
          ["--schema"],
          ["nodes"],
          ["nodes", "--output", "text"],
          ["turn-history", "trn_1"],
          ["dispatched", "ses_1"],
          ["tool-history", "ses_1", "call_1"],
          ["export", "--out", untouchedExportDir],
          ["tickets", "export", "--out", untouchedExportDir],
        ]) {
          const managedRes = spawnSync(packedBin, args, {
            cwd: consumerDir,
            encoding: "utf8",
            env: {
              ...isolatedEnv,
              STAR_MANAGED: "1",
              STAR_HUB_READ_URL: trapUrl,
              STAR_HUB_READ_TOKEN: "tok_packed_managed",
            },
          });
          assert.equal(
            managedRes.status,
            1,
            `Expected packed star-hub STAR_MANAGED=1 exit 1 for ${args.join(" ")}`,
          );
          assert.equal(managedRes.stdout, "");
          const errBody = JSON.parse(managedRes.stderr) as {
            readonly schemaVersion: string;
            readonly outputMode: string;
            readonly variant: string;
            readonly data: { readonly code: string };
          };
          assert.equal(errBody.schemaVersion, "3");
          assert.equal(errBody.outputMode, "structured");
          assert.equal(errBody.variant, "managedForbidden");
          assert.equal(errBody.data.code, "MANAGED_RECURSION_FORBIDDEN");
        }
        assert.equal(managedHttpHits, 0);
        assert.equal(existsSync(untouchedExportDir), false);
      } finally {
        await new Promise<void>((resolve) => trapServer.close(() => resolve()));
      }

      assert.deepStrictEqual(
        snapshotTree(consumerHome),
        initialHomeSnapshot,
        "Running packed @boringparts/star-hub must not modify caller Agent configuration or create ~/.star",
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);
