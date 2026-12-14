# @boringparts/star-hub

Standalone read-only CLI (`star-hub`) for querying archived node catalogs, quotas, sessions, transcripts, and sparse usage ledgers from a Star Hub (`ghcr.io/boringparts/star-hub`), and exporting portable offline JSONL bundles. Requires no local `star` daemon, node configuration, or coding harnesses.

- **Requires**: Node.js ≥ 24 (`>=24.0.0`, officially verified on Linux x64) and a running Star Hub URL with a read-only bearer token (`STAR_HUB_READ_TOKEN`).
- **Full documentation, Hub Compose deployment, and compatibility guide**: [https://github.com/boringparts/star#readme](https://github.com/boringparts/star#readme)
- **Outer-caller agent skill**: [skills/star-hub/SKILL.md](https://github.com/boringparts/star/blob/main/skills/star-hub/SKILL.md)

## Install

```bash
# Pin exact version or omit @0.1.0 for latest
npm install -g @boringparts/star-hub@0.1.0
```

Installing this package never modifies your agent configurations automatically.

## Quick Start

```bash
export STAR_HUB_URL=http://127.0.0.1:4310
export STAR_HUB_READ_TOKEN="<your-read-token>"

star-hub nodes
star-hub sessions
star-hub session <sessionId>
star-hub export --session <sessionId> --out ./hub-export --strict
```

`star-hub` accepts read-only tokens only (`STAR_HUB_INGEST_TOKEN` returns HTTP `403`). Inspect full command syntax, pagination rules, and JSON schemas from the installed binary:

```bash
star-hub --help
star-hub <command> --help
star-hub <command> --schema
```

## License

[MIT](https://github.com/boringparts/star/blob/main/LICENSE) — Copyright (c) 2026 boringparts.
