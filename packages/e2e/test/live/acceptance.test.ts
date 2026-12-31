import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

import { pinnedHarnessVersions } from "@star/tooling-config/harness-versions";
import { resolveHarnessInstallDir } from "@star/tooling-config/verification-env";

import {
  parseLiveSelection,
  selectLiveTarget,
  liveStatus,
  checkLiveTurn,
  isStoppedLiveTurn,
} from "./acceptance.ts";

void it("selects latest for all harnesses by default and scopes overrides to one harness", () => {
  const defaults = parseLiveSelection([]);
  assert.equal(defaults.version, "latest");
  assert.deepEqual([...defaults.harnesses].sort(), [
    "agy",
    "codex",
    "mcode",
    "opencode",
  ]);
  assert.deepEqual(
    parseLiveSelection([
      "--harness",
      "opencode",
      "--version",
      "2.7.0",
      "--model",
      "example/foo",
    ]),
    { harnesses: ["opencode"], version: "2.7.0", model: "example/foo" },
  );
  assert.equal(parseLiveSelection(["--channel", "pinned"]).version, "pinned");
  assert.throws(
    () => parseLiveSelection(["--model", "example/foo"]),
    /--harness/u,
  );
  assert.throws(
    () => parseLiveSelection(["--harness", "unknown"]),
    /--harness/u,
  );
  assert.throws(
    () =>
      parseLiveSelection([
        "--channel",
        "latest",
        "--version",
        "2.7.0",
        "--harness",
        "opencode",
      ]),
    /--version/u,
  );
});

void it("uses one enabled OpenCode model from a single provider and never substitutes a requested model", () => {
  const observedAt = "2026-11-01T00:00:00.000Z";
  const model = {
    harness: "opencode",
    provider: "example",
    model: "example/first",
    enabled: true,
    supportedEfforts: [],
    observedAt,
  };
  const catalog = {
    harnesses: [
      {
        harness: "opencode",
        status: "ready" as const,
        version: "2.7.0",
        observedAt,
      },
    ],
    models: [
      { ...model, harness: "mcode" },
      { ...model, model: "example/disabled", enabled: false },
      model,
      { ...model, model: "example/second" },
    ],
  };
  const probe = { harness: "opencode" as const, version: "2.7.0", catalog };
  assert.deepEqual(selectLiveTarget(probe), {
    status: "PASS",
    target: {
      harness: "opencode",
      provider: "example",
      model: "example/first",
    },
  });
  assert.deepEqual(selectLiveTarget({ ...probe, model: "example/second" }), {
    status: "PASS",
    target: {
      harness: "opencode",
      provider: "example",
      model: "example/second",
    },
  });
  for (const unavailable of ["example/disabled", "unknown/first"]) {
    assert.equal(
      selectLiveTarget({ ...probe, model: unavailable }).status,
      "UNVERIFIED",
    );
  }
  assert.equal(
    selectLiveTarget({ ...probe, version: "2.6.0" }).status,
    "UNVERIFIED",
  );
  for (const status of ["auth_failed", "protocol_error"] as const) {
    assert.equal(
      selectLiveTarget({
        ...probe,
        catalog: {
          ...catalog,
          harnesses: [{ ...catalog.harnesses[0]!, status }],
        },
      }).status,
      status === "auth_failed" ? "UNVERIFIED" : "FAIL",
    );
  }
});

void it("reports missing service access separately from a verified failure and requires every shared check", () => {
  const unavailable = checkLiveTurn(
    {
      status: "failed",
      error: { code: "rate_limited", message: "Retry later" },
    },
    "2.7.0",
  );
  const failed = checkLiveTurn(
    {
      status: "failed",
      error: { code: "protocol_error", message: "Unsupported protocol" },
    },
    "2.7.0",
  );
  const passed = checkLiveTurn({ status: "completed" }, "2.7.0");
  assert.equal(unavailable.status, "UNVERIFIED");
  assert.equal(failed.status, "FAIL");
  assert.equal(passed.status, "PASS");
  assert.equal(
    checkLiveTurn(
      { status: "completed", observedTarget: { harnessVersion: "2.4.5" } },
      "2.7.0",
    ).status,
    "UNVERIFIED",
  );
  const checks = {
    environment: passed,
    archiveConfirmation: passed,
    hubArchive: passed,
    offlineExport: passed,
    cleanup: passed,
  };
  assert.equal(liveStatus([passed], checks), "PASS");
  assert.equal(
    liveStatus([unavailable, passed, passed, passed], checks),
    "UNVERIFIED",
  );
  assert.equal(
    liveStatus([unavailable, failed, passed, passed], checks),
    "FAIL",
  );
  for (const name of Object.keys(checks)) {
    assert.equal(liveStatus([passed], { ...checks, [name]: failed }), "FAIL");
    assert.equal(
      liveStatus([passed], { ...checks, [name]: unavailable }),
      "UNVERIFIED",
    );
  }
});

void it("reports every missing installation, scopes explicit selection, and exits before using accounts or Docker", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "star-live-test-"));
  try {
    for (const args of [
      ["--channel", "pinned"],
      ["--harness", "opencode", "--model", "example/foo", "--version", "2.4.5"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL("../../scripts/test-live.ts", import.meta.url)),
          ...args,
        ],
        {
          cwd,
          env: { STAR_VERIFICATION_HARNESS_DIR: cwd, PATH: "" },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /LIVE HARNESS ACCEPTANCE REPORT/u);
      const report = JSON.parse(
        await readFile(
          path.join(cwd, "test-results", "live-report.json"),
          "utf8",
        ),
      ) as {
        overallStatus: string;
        harnesses: {
          harness: string;
          status: string;
          stage: string;
          expectedVersion: string;
          requestedModel?: string;
          error?: string;
        }[];
        shared: { environment: { status: string } };
      };
      assert.equal(report.overallStatus, "UNVERIFIED");
      assert.deepEqual(
        report.harnesses.map((item) => item.harness).sort(),
        args.includes("--harness")
          ? ["opencode"]
          : ["agy", "codex", "mcode", "opencode"],
      );
      assert.equal(report.shared.environment.status, "UNVERIFIED");
      for (const item of report.harnesses) {
        assert.equal(item.status, "UNVERIFIED");
        assert.equal(item.stage, "preparation");
        assert.ok(item.error?.includes(cwd));
        if (args.includes("--harness")) {
          assert.equal(item.expectedVersion, "2.4.5");
          assert.equal(item.requestedModel, "example/foo");
        }
      }
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

void it("keeps verified versions when shared setup fails and redacts credentials in other probe failures", async () => {
  const cwd = await mkdtemp(path.join(tmpdir(), "star-live-redaction-"));
  const env = {
    STAR_VERIFICATION_HARNESS_DIR: cwd,
    PATH: "",
    OPENAI_API_KEY: "example-api-key",
  };
  try {
    for (const [harness, command] of [
      [
        "codex",
        "echo 'example-api-key Authorization: Bearer example-login-token' >&2\nexit 1",
      ],
      ["opencode", `echo ${pinnedHarnessVersions.opencode.version}`],
      ["mcode", "echo 99.98.97"],
    ] as const) {
      const bin = path.join(
        resolveHarnessInstallDir(
          harness,
          pinnedHarnessVersions[harness].version,
          env,
        ),
        "bin",
      );
      await mkdir(bin, { recursive: true });
      await writeFile(path.join(bin, harness), `#!/bin/sh\n${command}\n`, {
        mode: 0o755,
      });
    }
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL("../../scripts/test-live.ts", import.meta.url)),
        "--channel",
        "pinned",
      ],
      { cwd, env, encoding: "utf8", timeout: 15_000 },
    );
    assert.equal(result.status, 1, result.stderr);
    const serialized = await readFile(
      path.join(cwd, "test-results", "live-report.json"),
      "utf8",
    );
    const report = JSON.parse(serialized) as {
      overallStatus: string;
      harnesses: {
        harness: string;
        stage: string;
        status: string;
        actualVersion?: string;
      }[];
    };
    assert.equal(report.overallStatus, "UNVERIFIED");
    const opencode = report.harnesses.find(
      (item) => item.harness === "opencode",
    );
    assert.equal(opencode?.stage, "environment");
    assert.equal(
      opencode?.actualVersion,
      pinnedHarnessVersions.opencode.version,
    );
    const mcode = report.harnesses.find((item) => item.harness === "mcode");
    assert.equal(mcode?.stage, "preparation");
    assert.equal(mcode?.actualVersion, "99.98.97");
    assert.ok(report.harnesses.every((item) => item.status === "UNVERIFIED"));
    assert.match(serialized, /REDACTED/u);
    assert.doesNotMatch(
      result.stdout + result.stderr + serialized,
      /example-api-key|example-login-token/u,
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

void it("distinguishes a model missing in the worktree from a rejected native session", () => {
  const unavailable = checkLiveTurn(
    {
      status: "failed",
      error: {
        code: "harness_error",
        message:
          "Model 'example/foo' is not available or enabled in OpenCode workspace '/repo'.",
      },
    },
    "2.7.0",
  );
  const resume = checkLiveTurn(
    {
      status: "failed",
      observedTarget: { nativeSessionId: "native-1" },
      error: { code: "not_found", message: "Session not found" },
    },
    "0.9.4",
  );
  const missing = checkLiveTurn(
    {
      status: "failed",
      error: {
        code: "not_found",
        message: "Executable 'mcode' was not found on daemon PATH.",
      },
    },
    "0.9.4",
  );
  assert.deepEqual(
    [unavailable.status, resume.status, missing.status],
    ["UNVERIFIED", "FAIL", "UNVERIFIED"],
  );
});

void it("accepts a lost turn as stopped for cleanup while failing the crashed session", () => {
  const lost = {
    turnId: "first",
    status: "lost",
    error: { code: "process_crashed", message: "Worker exited" },
  } as const;
  assert.equal(isStoppedLiveTurn("first", lost), true);
  assert.equal(checkLiveTurn(lost, "2.7.0").status, "FAIL");
  assert.equal(isStoppedLiveTurn("second", lost), false);
  assert.equal(
    isStoppedLiveTurn("first", { ...lost, status: "unknown" }),
    false,
  );
  assert.equal(isStoppedLiveTurn("first", undefined), false);
});
