import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { verifyIsolatedHarness } from "@star/tooling-config/verification-env";

import {
  CODEX_REQUIRED_SCHEMA_FILES,
  assertCodexSchemasCompatible,
  codexJsonSchemaObjectSchema,
  type CodexJsonSchemaObject,
} from "../support/adapter-compatibility-checks.ts";
import { withPackageTempDir } from "../support/codex-test-env.ts";

function readCodexSchema(filePath: string): CodexJsonSchemaObject {
  assert.ok(
    existsSync(filePath),
    `Expected generated schema file: ${filePath}`,
  );
  return codexJsonSchemaObjectSchema.parse(
    JSON.parse(readFileSync(filePath, "utf8")),
  );
}

void describe("Codex JSON schema compatibility", () => {
  void it("fails explicitly when the selected codex binary is missing or version-mismatched", async () => {
    assert.throws(
      () =>
        verifyIsolatedHarness("codex", process.env, {
          binDirOverride: "/tmp/star-nonexistent-codex-bin",
        }),
      /Isolated verification harness 'codex'.*missing.*setup:verification-env/u,
    );

    await withPackageTempDir("codex-mismatch-", (binDir) => {
      const fakeCodex = path.join(binDir, "codex");
      writeFileSync(fakeCodex, "#!/bin/sh\necho 'codex-cli 0.0.1'\n", "utf8");
      chmodSync(fakeCodex, 0o755);
      assert.throws(
        () =>
          verifyIsolatedHarness("codex", process.env, {
            binDirOverride: binDir,
          }),
        /Isolated verification harness 'codex' version mismatch.*setup:verification-env/u,
      );
    });
  });

  void it("verifies selected codex version and validates all depended request & notification schemas", async () => {
    const { executable } = verifyIsolatedHarness("codex");

    await withPackageTempDir("codex-schema-", (outDir) => {
      execFileSync(
        executable,
        ["app-server", "generate-json-schema", "--out", outDir],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
        },
      );

      const schemas: Record<string, CodexJsonSchemaObject> = {};
      for (const relPath of CODEX_REQUIRED_SCHEMA_FILES) {
        schemas[relPath] = readCodexSchema(path.join(outDir, relPath));
      }
      assertCodexSchemasCompatible(schemas);
    });
  });
});
