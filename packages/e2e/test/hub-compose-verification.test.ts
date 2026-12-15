import assert from "node:assert/strict";
import { it } from "node:test";

import { makeStandaloneComposeEnv } from "./support/hub-compose.ts";
import { assertPid1RunsHubServer } from "./support/joint-acceptance.ts";

void it("isolates Compose from host settings while honoring explicit overrides", () => {
  const ambient = {
    STAR_HUB_IMAGE: "other",
    STAR_HUB_READ_TOKEN: "other",
    DOCKER_DEFAULT_PLATFORM: "linux/arm64",
    PATH: "/bin",
  };
  assert.deepEqual(
    makeStandaloneComposeEnv({ STAR_HUB_IMAGE: "local" }, ambient),
    { STAR_HUB_IMAGE: "local", PATH: "/bin" },
  );
});

void it("accepts direct and QEMU binfmt PID 1 cmdlines for hub server and rejects shell or package-manager wrappers", () => {
  for (const validCmdline of [
    "node dist/server.js",
    "/usr/bin/qemu-aarch64 /usr/local/bin/node node dist/server.js",
    "/usr/bin/qemu-aarch64-static /usr/local/bin/node node dist/server.js",
    "/usr/bin/qemu-x86_64 /usr/local/bin/node node dist/server.js",
    "/usr/bin/qemu-x86_64-static /usr/bin/node node dist/server.js",
  ]) {
    assertPid1RunsHubServer(validCmdline, "hubB");
  }

  for (const invalidCmdline of [
    "",
    "/bin/sh -c node dist/server.js",
    "sh -c 'node dist/server.js'",
    "npm start",
    "pnpm start",
    "/usr/bin/qemu-aarch64 /bin/sh /bin/sh -c node dist/server.js",
    "/usr/bin/qemu-aarch64 /usr/local/bin/node node dist/server.js --extra",
  ]) {
    assert.throws(
      () => assertPid1RunsHubServer(invalidCmdline, "hubB"),
      (err: unknown) =>
        err instanceof Error &&
        err.message.includes("hubB") &&
        err.message.includes("node dist/server.js"),
    );
  }
});
