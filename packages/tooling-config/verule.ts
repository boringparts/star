import { defineConfig } from "@boringparts/verule";

import { cliNoGlobalOutput } from "./rules/cli-no-global-output.ts";
import { cliNoProcessExit } from "./rules/cli-no-process-exit.ts";
import { packageFsBoundary } from "./rules/package-fs-boundary.ts";

export default defineConfig({
  projects: [
    "tsconfig.json",
    "packages/tooling-config/tsconfig.json",
    "packages/protocol/tsconfig.json",
    "packages/star/tsconfig.json",
    "packages/star-hub/tsconfig.json",
    "apps/api/tsconfig.json",
    "packages/e2e/tsconfig.json",
  ],
  rules: [cliNoGlobalOutput, cliNoProcessExit, packageFsBoundary],
});
