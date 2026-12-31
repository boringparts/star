import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { it } from "node:test";

import {
  buildHubImages,
  makeStandaloneComposeEnv,
  startIsolatedHubCompose,
} from "./support/hub-compose.ts";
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

void it("retries only outstanding image removals after partial Docker cleanup", async (t) => {
  const bin = await mkdtemp(path.join(tmpdir(), "star-hub-images-test-"));
  const original = process.env;
  t.after(async () => {
    process.env = original;
    await rm(bin, { recursive: true, force: true });
  });
  await writeFile(
    path.join(bin, "pnpm"),
    `#!/bin/sh
if [ "$1" = --filter ]; then echo 1.0.0; exit 0; fi
echo "$5" > "$(dirname "$0")/$7"
`,
    { mode: 0o755 },
  );
  await writeFile(
    path.join(bin, "docker"),
    `#!/bin/sh
if [ "$1" = info ]; then echo amd64; exit 0; fi
shift 2
for tag in "$@"; do
  image="$(dirname "$0")/$tag"
  if [ ! -e "$image" ]; then echo 'already removed' >&2; exit 1; fi
  if [ "$(cat "$image")" = linux/arm64 ]; then
    echo ready > "$image"
    echo 'image busy' >&2
    exit 1
  fi
  rm "$image"
done
`,
    { mode: 0o755 },
  );
  process.env = {
    ...original,
    PATH: bin + path.delimiter + original.PATH,
    STAR_VERIFY_PLATFORMS: "dual",
  };
  const images = await buildHubImages();
  await assert.rejects(images.cleanup(), /image busy/u);
  await Promise.all([images.cleanup(), images.cleanup()]);
  await images.cleanup();
});

void it("retries Compose down after failure and reuses its successful cleanup", async (t) => {
  const bin = await mkdtemp(path.join(tmpdir(), "star-hub-compose-test-"));
  const original = process.env;
  t.after(async () => {
    process.env = original;
    await rm(bin, { recursive: true, force: true });
  });
  const composePath = path.join(bin, "compose.yaml");
  await writeFile(composePath, "services: {}\n");
  await writeFile(
    path.join(bin, "docker"),
    `#!/bin/sh
case "$1" in
  exec) echo '["linux","x64","@star/api","1.0.0"]' ;;
  inspect) echo '[{"Image":"local"}]' ;;
  compose)
    if [ ! -r "$3" ]; then echo "configuration missing" >&2; exit 1; fi
    if [ "$6" = ps ]; then echo '{"ID":"test","Health":"healthy"}'; fi
    if [ "$6" = down ] && [ "$BLOCK_DOWN" = 1 ]; then
      echo 'volume busy' >&2
      exit 1
    fi
    ;;
esac
`,
    { mode: 0o755 },
  );
  process.env = {
    ...original,
    PATH: bin,
    STAR_TEST_HUB_BIND_HOST: "127.0.0.1",
    BLOCK_DOWN: "1",
  };
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({ status: "ok" }),
  );
  const hub = await startIsolatedHubCompose({
    mode: "e2e",
    image: {
      tag: "local",
      version: "1.0.0",
      platform: "linux/amd64",
      composePath,
    },
    readyTimeoutMs: 2000,
  });
  await assert.rejects(hub.cleanup(), /volume busy/u);
  await assert.rejects(hub.cleanup(), /volume busy/u);
  process.env.BLOCK_DOWN = "0";
  await hub.cleanup();
  process.env.BLOCK_DOWN = "1";
  await hub.cleanup();
});
