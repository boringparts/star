import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

void it("serves health over HTTP from the built API", async (t) => {
  const entry = fileURLToPath(import.meta.resolve("@star/api/server"));
  const server = spawn(process.execPath, [entry], {
    env: { ...process.env, PORT: "0" },
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 10_000,
  });
  const closed = once(server, "close");
  t.after(async () => {
    server.kill();
    await closed;
  });

  for await (const line of createInterface({ input: server.stdout })) {
    const address = /http:\/\/localhost:\d+/u.exec(line);
    if (!address) continue;

    const response = await fetch(new URL("/api/health", address[0]));
    assert.equal(response.status, 200);
    assert.deepStrictEqual(await response.json(), { status: "ok" });
    return;
  }
  assert.fail("API exited before reporting a listening address");
});
