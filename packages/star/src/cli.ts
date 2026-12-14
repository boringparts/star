#!/usr/bin/env node
import { createRequire } from "node:module";

import { nodeCliOutput } from "@boringparts/cli-contract/node";

import { cliCommandIdentity } from "./cli-command-identity.ts";
import { runCli } from "./main.ts";

const require = createRequire(import.meta.url);
const controller = new AbortController();
const settleController = new AbortController();

const onSigint = () => {
  if (!controller.signal.aborted) {
    controller.abort("SIGINT");
  } else {
    settleController.abort("SIGINT");
  }
};
const onSigterm = () => {
  if (!controller.signal.aborted) {
    controller.abort("SIGTERM");
  } else {
    settleController.abort("SIGTERM");
  }
};
const onStdoutError = (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") {
    if (process.exitCode === undefined) {
      process.exitCode = 0;
    }
    return;
  }
  throw error;
};
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);
process.stdout.on("error", onStdoutError);

try {
  process.exitCode = await runCli({
    argv: process.argv,
    cwd: process.cwd(),
    env: process.env,
    stdin: process.stdin,
    signal: controller.signal,
    settleSignal: settleController.signal,
    write: nodeCliOutput({ stdout: process.stdout, stderr: process.stderr }),
    // Keep manifest reading and identity validation inside runCli's unexpected-failure boundary.
    get identity() {
      return cliCommandIdentity(require("../package.json"));
    },
  });
} finally {
  process.off("SIGINT", onSigint);
  process.off("SIGTERM", onSigterm);
  process.stdout.off("error", onStdoutError);
}
