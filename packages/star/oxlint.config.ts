import lintConfiguration from "@star/tooling-config/oxlint";
import { defineConfig } from "oxlint";

const restrictApiRuntimeImport = {
  group: ["@star/api", "@star/api/*"],
  allowTypeImports: true,
  message:
    "@boringparts/star must have zero runtime dependency on @star/api; use `import type` only.",
};

export default defineConfig({
  extends: [lintConfiguration],
  options: { typeAware: true },
  overrides: [
    // Fallback for src/**/*.ts files outside the explicit layer overrides below;
    // keep this first so it never shadows layer-specific `no-restricted-imports`.
    {
      files: ["src/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [restrictApiRuntimeImport],
          },
        ],
      },
    },
    {
      files: ["src/cli.ts", "src/main.ts", "src/cli/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message: "CLI layer must not import node:sqlite.",
              },
              {
                name: "node:http",
                message:
                  "CLI layer must use src/client/* (SDK) instead of node:http.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                ],
                message:
                  "CLI layer must communicate with daemon solely via src/client/* (SDK).",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      files: ["src/client/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message: "Client SDK layer must not import node:sqlite.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/cli.ts",
                  "**/main.ts",
                  "**/daemon/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                ],
                message:
                  "Client SDK layer must communicate with daemon solely via src/rpc/* and src/shared/*.",
              },
              restrictApiRuntimeImport,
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
                message: "RPC layer must not import node:sqlite.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/client/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                  "**/daemon/**",
                  "!**/daemon/app.ts",
                ],
                message:
                  "RPC layer may only reference DaemonApi type from daemon/app.ts.",
              },
              {
                group: ["**/daemon/app.ts"],
                allowTypeImports: true,
                message:
                  "RPC layer must use `import type { DaemonApi }` from daemon/app.ts.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      files: ["src/daemon/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/client/**",
                  "**/rpc/**",
                  "**/cli.ts",
                  "**/main.ts",
                ],
                message:
                  "Daemon layer must not depend on CLI, client SDK, or RPC layers.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      files: ["src/storage/**/*.ts", "src/worktree/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/adapters/**",
                  "**/sync/**",
                  "**/cli.ts",
                  "**/main.ts",
                ],
                message:
                  "Storage and worktree modules must remain leaf infrastructure layers.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      files: ["src/adapters/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message:
                  "Adapters emit events to coordinator; do not touch SQLite.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/sync/**",
                  "**/cli.ts",
                  "**/main.ts",
                ],
                message:
                  "Adapters must not depend on daemon, CLI, client, storage, or worktree modules.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      files: ["src/sync/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/adapters/**",
                  "**/worktree/**",
                  "**/cli.ts",
                  "**/main.ts",
                ],
                message:
                  "Sync layer must stay decoupled from CLI, client, RPC, daemon, adapters, and worktree modules.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      files: ["src/tickets/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message:
                  "Ticket graph core must remain independent of node:sqlite (use history-store.ts).",
              },
              {
                name: "hono",
                message: "Ticket graph module must not depend on hono.",
              },
              {
                name: "@hono/node-server",
                message:
                  "Ticket graph module must not depend on @hono/node-server.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/cli.ts",
                  "**/main.ts",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                ],
                message:
                  "Ticket graph module must stay strictly local and decoupled from daemon, RPC, client, CLI, storage, worktree, adapters, and sync layers.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      // Dedicated local ticket history store loads node:sqlite lazily without starting a daemon.
      files: ["src/tickets/history-store.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "hono",
                message: "Ticket graph module must not depend on hono.",
              },
              {
                name: "@hono/node-server",
                message:
                  "Ticket graph module must not depend on @hono/node-server.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/cli.ts",
                  "**/main.ts",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                ],
                message:
                  "Ticket graph module must stay strictly local and decoupled from daemon, RPC, client, CLI, storage, worktree, adapters, and sync layers.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      // Outbox bridge lazily imports StarStorage only when archiveMode === "hub"
      // and wakes or spawns the daemon without pulling in hono or adapters.
      files: ["src/tickets/outbox-bridge.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message:
                  "Use StarStorage lazily instead of importing node:sqlite directly in outbox-bridge.ts.",
              },
              {
                name: "hono",
                message: "Ticket graph module must not depend on hono.",
              },
              {
                name: "@hono/node-server",
                message:
                  "Ticket graph module must not depend on @hono/node-server.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/cli.ts",
                  "**/main.ts",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                ],
                message:
                  "Ticket outbox bridge may only access storage/sqlite.ts lazily and shared leaf modules.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      files: ["src/shared/**/*.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            paths: [
              {
                name: "node:sqlite",
                message: "Shared leaf modules must not import node:sqlite.",
              },
            ],
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                  "**/cli.ts",
                  "**/main.ts",
                ],
                message: "Shared leaf modules must not depend on upper layers.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
    {
      // Dedicated read-only generation probe needs node:sqlite without creating side-effect files.
      files: ["src/shared/state-generation.ts"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "**/cli/**",
                  "**/client/**",
                  "**/rpc/**",
                  "**/daemon/**",
                  "**/storage/**",
                  "**/worktree/**",
                  "**/adapters/**",
                  "**/sync/**",
                  "**/cli.ts",
                  "**/main.ts",
                ],
                message: "Shared leaf modules must not depend on upper layers.",
              },
              restrictApiRuntimeImport,
            ],
          },
        ],
      },
    },
  ],
});
