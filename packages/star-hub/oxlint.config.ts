import lintConfiguration from "@star/tooling-config/oxlint";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
    {
      files: ["src/cli.ts", "src/main.ts", "src/cli/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message: "star-hub must never access SQLite directly.",
              },
              {
                name: "node:http",
                message: "CLI layer must use src/rpc/* instead of node:http.",
              },
              {
                name: "@star/api",
                message: "star-hub must not import @star/api runtime.",
              },
              {
                name: "@star/api/server",
                message: "star-hub must not import @star/api/server.",
              },
              {
                name: "@star/api/rpc",
                message:
                  "CLI layer must access HubApi exclusively through src/rpc/*.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["src/rpc/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message: "star-hub RPC layer must never import node:sqlite.",
              },
              {
                name: "@star/api",
                message: "RPC layer must not import @star/api runtime.",
              },
              {
                name: "@star/api/server",
                message: "RPC layer must not import @star/api/server.",
              },
              {
                name: "@star/api/rpc",
                allowTypeImports: true,
                message:
                  "RPC layer must use `import type { HubApi }` from @star/api/rpc.",
              },
            ],
          },
        ],
      },
    },
  ],
});
