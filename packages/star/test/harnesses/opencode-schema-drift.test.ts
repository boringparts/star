import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, it } from "node:test";

import { verifyIsolatedHarness } from "@star/tooling-config/verification-env";
import { z } from "zod";

import {
  assertOpenCodeOpenApiCompatible,
  openApiDocSchema,
} from "../support/adapter-compatibility-checks.ts";
import { withPackageTempDir } from "../support/codex-test-env.ts";

void describe("OpenCode OpenAPI schema compatibility", () => {
  void it(
    "fails explicitly when the selected opencode binary is missing or version-mismatched",
    { timeout: 60_000 },
    async () => {
      assert.throws(
        () =>
          verifyIsolatedHarness("opencode", process.env, {
            binDirOverride: "/tmp/star-nonexistent-opencode-bin",
          }),
        /Isolated verification harness 'opencode'.*missing.*setup:verification-env/u,
      );

      await withPackageTempDir("opencode-mismatch-", (binDir) => {
        const fakeOpenCode = path.join(binDir, "opencode");
        writeFileSync(
          fakeOpenCode,
          "#!/bin/sh\necho 'opencode v0.0.1'\n",
          "utf8",
        );
        chmodSync(fakeOpenCode, 0o755);
        assert.throws(
          () =>
            verifyIsolatedHarness("opencode", process.env, {
              binDirOverride: binDir,
            }),
          /Isolated verification harness 'opencode' version mismatch.*setup:verification-env/u,
        );
      });
    },
  );

  void it(
    "verifies live /openapi.json contract across consumed endpoints, query params, control APIs, usage limits, and V2Event types",
    { timeout: 60_000 },
    async () => {
      const { executable, version } = verifyIsolatedHarness("opencode");

      await withPackageTempDir("opencode-schema-", async (tempDir) => {
        const homeDir = path.join(tempDir, "home");
        const xdgData = path.join(tempDir, "xdg-data");
        const xdgConfig = path.join(tempDir, "xdg-config");
        const xdgState = path.join(tempDir, "xdg-state");
        const xdgCache = path.join(tempDir, "xdg-cache");
        for (const dir of [homeDir, xdgData, xdgConfig, xdgState, xdgCache]) {
          mkdirSync(dir, { recursive: true });
        }

        const password = "opencode-contract-password-entropy";
        const child = spawn(executable, ["serve", "--stdio", "--port", "0"], {
          cwd: tempDir,
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            HOME: homeDir,
            XDG_DATA_HOME: xdgData,
            XDG_CONFIG_HOME: xdgConfig,
            XDG_STATE_HOME: xdgState,
            XDG_CACHE_HOME: xdgCache,
            OPENCODE_DB: ":memory:",
            OPENCODE_DISABLE_AUTOUPDATE: "1",
            OPENCODE_PASSWORD: password,
          },
        });

        const stderrChunks: string[] = [];
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk: string) => {
          stderrChunks.push(chunk);
        });

        const exitPromise = new Promise<{
          readonly code: number | null;
          readonly signal: NodeJS.Signals | null;
        }>((resolve) => {
          child.once("exit", (code, signal) => {
            resolve({ code, signal });
          });
        });

        try {
          const baseUrl = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => {
              reject(
                new Error(
                  `Timed out waiting for opencode serve URL line. stderr=${stderrChunks.join("")}`,
                ),
              );
            }, 15_000);
            const rl = createInterface({ input: child.stdout });
            rl.once("line", (line) => {
              clearTimeout(timer);
              rl.close();
              try {
                const parsed = z
                  .object({ url: z.string().url() })
                  .parse(JSON.parse(line));
                resolve(parsed.url);
              } catch (err) {
                reject(err);
              }
            });
            child.once("exit", (code, signal) => {
              clearTimeout(timer);
              reject(
                new Error(
                  `opencode serve exited prematurely (${String(code)}/${String(signal)}). stderr=${stderrChunks.join("")}`,
                ),
              );
            });
          });

          const unauthRes = await fetch(`${baseUrl}/api/info`, {
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(
            unauthRes.status,
            401,
            "Expected OPENCODE_PASSWORD Basic Auth protection on /api/info",
          );

          const authHeader = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
          const infoRes = await fetch(`${baseUrl}/api/info`, {
            headers: { authorization: authHeader },
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(infoRes.status, 200);
          const infoJson = z
            .object({ version: z.string(), pid: z.number().int().positive() })
            .parse(await infoRes.json());
          assert.equal(infoJson.version, version);

          const openApiRes = await fetch(`${baseUrl}/openapi.json`, {
            headers: { authorization: authHeader },
            signal: AbortSignal.timeout(10_000),
          });
          assert.equal(openApiRes.status, 200);
          const doc = openApiDocSchema.parse(await openApiRes.json());
          assertOpenCodeOpenApiCompatible(doc);
        } finally {
          child.stdin.end();
          const exitResult = await Promise.race([
            exitPromise,
            new Promise<{
              readonly code: number | null;
              readonly signal: NodeJS.Signals | null;
            }>((resolve) =>
              setTimeout(() => {
                child.kill("SIGKILL");
                resolve({ code: null, signal: "SIGKILL" });
              }, 5000),
            ),
          ]);
          assert.equal(
            exitResult.code,
            0,
            `Expected opencode serve to exit 0 cleanly on stdin EOF, got code=${String(exitResult.code)} signal=${String(exitResult.signal)}`,
          );
        }
      });
    },
  );
});
