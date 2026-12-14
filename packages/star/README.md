# @boringparts/star

Node CLI (`star`), local node daemon, and Node.js SDK for running and observing coding-agent sessions across local harnesses (`codex`, `agy`, `opencode`, `mcode`).

- **Requires**: Node.js ≥ 24 (`>=24.0.0`, officially verified on Linux x64) and at least one locally installed coding harness.
- **Full documentation, Hub setup, and compatibility guide**: [https://github.com/boringparts/star#readme](https://github.com/boringparts/star#readme)
- **Outer-caller agent skill**: [skills/star/SKILL.md](https://github.com/boringparts/star/blob/main/skills/star/SKILL.md)

## Install

```bash
# CLI (pin exact version or omit @0.1.0 for latest)
npm install -g @boringparts/star@0.1.0

# Node.js SDK in a project
npm install @boringparts/star@0.1.0
```

Installing this package never modifies your agent configurations automatically.

## Quick Start (CLI)

```bash
star setup --no-hub
star models --refresh
star invoke --harness <harness> --model <model> --workspace worktree --prompt "Summarize this repository."
```

Inspect full command usage, constraints, and JSON schemas directly from the installed binary:

```bash
star --help
star <command> --help
star <command> --schema
```

## Node.js SDK

Both `@boringparts/star` and `@boringparts/star/client` export the same SDK (`createStarClient`, `StarClientError`, `isStarClientError`) and TypeScript types, connecting to the same local node daemon as the `star` CLI:

```js
import { createStarClient } from "@boringparts/star";
// Or: import { createStarClient } from "@boringparts/star/client";

const client = createStarClient({ cwd: process.cwd() });
const catalog = await client.listModels({ refresh: true });
```

See the [root README](https://github.com/boringparts/star#readme) for a complete runnable SDK example and optional Star Hub integration.

## License

[MIT](https://github.com/boringparts/star/blob/main/LICENSE) — Copyright (c) 2026 boringparts.
