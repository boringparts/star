# star

Run and observe local coding-agent sessions across multiple coding harnesses (`codex`, `agy`, `opencode`, `mcode`) from one CLI and Node.js SDK. Each node works standalone on a single machine, and can optionally report session archives to a centralized Star Hub.

## Deliverables

| Deliverable                | Artifact                              | Provides                                                                                            |
| -------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Node CLI, daemon & SDK     | `@boringparts/star` (npm)             | `star` CLI, local node daemon, and Node.js SDK (`@boringparts/star` and `@boringparts/star/client`) |
| Archive query & export CLI | `@boringparts/star-hub` (npm)         | Standalone read-only `star-hub` CLI for querying and exporting Hub archives                         |
| Hub server image           | `ghcr.io/boringparts/star-hub` (GHCR) | Hub archive server image for `linux/amd64` and `linux/arm64`                                        |

## Prerequisites & Platforms

- **Node.js ≥ 24** (`>=24.0.0`) for `@boringparts/star` and `@boringparts/star-hub`.
- **Supported platforms**: CLI packages are officially verified on **Linux x64** (other platforms are not blocked at install time, though full compatibility is not guaranteed). `ghcr.io/boringparts/star-hub` supports **`linux/amd64`** and **`linux/arm64`**.
- **Coding harnesses** (on `star` nodes): at least one supported harness (`codex`, `agy`, `opencode`, or `mcode`) installed and authenticated locally.

## Quick Start: Local Node Only (No Hub)

Nodes retain sessions locally by default and do not require a Hub.

1. Install the node package:

```bash
npm install -g @boringparts/star@0.1.0
```

2. Optionally save local-only node configuration without starting the daemon (or pre-set a node name before initialization):

```bash
star setup --no-hub
# Or with an explicit node identifier before first start:
# star setup --node-name my-node --no-hub
```

3. Discover available harnesses and native model identifiers (auto-starts the local node daemon on demand):

```bash
star models --refresh
```

4. Dispatch a turn and wait for the result (replace `<harness>` and `<model>` with values from `star models`):

```bash
star invoke \
  --harness <harness> \
  --model <model> \
  --workspace worktree \
  --prompt "Summarize this repository."
```

- Without `--detach`, `star invoke` waits until the turn settles and prints structured JSON containing `sessionId`, `turnId`, `status`, and `resultText` (pass `--output text` for human-readable output, or `--json` as shorthand for `--output=json`).
- `--workspace worktree` checks out committed `HEAD` into a managed Git worktree (omitting uncommitted local edits; requires a Git repository with at least one commit). Use `--workspace inherit` to run in-place without deleting workspace files on close.
- Pass `--detach` to receive `{ sessionId, turnId, status }` on durable acceptance, then follow up with `star wait <turnId>`, `star status <turnId>`, `star logs <sessionId>`, `star transcript <sessionId>`, `star export --session <sessionId> --out ./session-export`, and `star close <sessionId>`.
- Inspect full command syntax, constraints, defaults, and JSON schemas directly from the installed binary:

```bash
star --help
star invoke --help
star invoke --schema
```

## Node.js SDK

Both the package root `@boringparts/star` and `@boringparts/star/client` export the exact same SDK functions (`createStarClient`, `StarClientError`, `isStarClientError`) and TypeScript types (`StarClient`, `InvokeAndWaitInput`, `ModelsResponse`, etc.). SDK calls talk to the same local node daemon and share the same configuration, node identity, and sessions as the `star` CLI.

Install `@boringparts/star` in your project:

```bash
npm install @boringparts/star@0.1.0
```

Create an ESM script (for example, `run-star.mjs`):

```js
import { createStarClient, isStarClientError } from "@boringparts/star";
// Or import from the client subpath (identical runtime exports and types):
// import { createStarClient, isStarClientError } from "@boringparts/star/client";

const client = createStarClient({ cwd: process.cwd() });

try {
  // Persist local-only mode without starting a stopped daemon:
  await client.configureNode({ noHub: true });

  // Probe local harnesses and pick an enabled model:
  const catalog = await client.listModels({ refresh: true });
  const target = catalog.models.find((entry) => entry.enabled);
  if (!target) {
    throw new Error("No enabled models found on this node.");
  }

  // Create a session, dispatch a turn, and wait for settlement:
  const result = await client.invokeAndWait({
    harness: target.harness,
    model: target.model,
    workspace: "inherit",
    prompt: "Summarize this directory in one sentence.",
    localOnly: true,
  });

  console.log("Session:", result.session.sessionId);
  console.log("Turn:", result.turn.turnId, result.turn.status);
  console.log("Result:", result.turn.resultText ?? "(no text output)");

  await client.closeSession({ sessionId: result.session.sessionId });
} catch (error) {
  if (isStarClientError(error)) {
    console.error(`[${error.category}:${error.code}] ${error.message}`);
  }
  throw error;
}
```

Run it with Node.js ≥ 24:

```bash
node run-star.mjs
```

## Deploy a Hub and Query Archives

You can deploy a Star Hub from the standalone [`compose.yaml`](compose.yaml) file without cloning the repository, installing Node.js on the Hub host, or building images locally.

1. Download [`compose.yaml`](compose.yaml):

```bash
curl -fsSLO https://raw.githubusercontent.com/boringparts/star/main/compose.yaml
```

2. Provide two **distinct, non-empty** bearer tokens (`STAR_HUB_INGEST_TOKEN` for node uploads and `STAR_HUB_READ_TOKEN` for read-only queries — the server refuses to start if either is missing or identical) and start the container:

```bash
export STAR_HUB_INGEST_TOKEN="$(openssl rand -hex 24)"
export STAR_HUB_READ_TOKEN="$(openssl rand -hex 24)"
docker compose up -d
```

- By default, `compose.yaml` binds `127.0.0.1:4310` (`STAR_HUB_BIND_HOST` / `STAR_HUB_PORT`), persists SQLite storage at `/data/hub.sqlite` (`STAR_HUB_DB_PATH`) on the named Docker volume `hub_data`, and pulls `ghcr.io/boringparts/star-hub:latest` (override via `STAR_HUB_IMAGE`).

3. Verify the Hub health check (`/healthz` returns HTTP `200` with `{"status":"ok"}`):

```bash
curl -fsS http://127.0.0.1:4310/healthz
```

4. Connect a `star` node using its ingest token via stdin:

```bash
printf '%s\n' "$STAR_HUB_INGEST_TOKEN" | star setup --hub-url http://127.0.0.1:4310 --token-stdin
```

- New sessions on this node now archive to the configured Hub unless `--local-only` is passed; existing sessions keep the archive destination assigned at creation.

5. Install `@boringparts/star-hub` (on the same machine or a separate machine without `star`, a local daemon, or coding harnesses) and run queries or offline exports using `STAR_HUB_READ_TOKEN`:

```bash
npm install -g @boringparts/star-hub@0.1.0

export STAR_HUB_URL=http://127.0.0.1:4310
export STAR_HUB_READ_TOKEN="<your-read-token>"

star-hub nodes
star-hub sessions
star-hub session <sessionId>
star-hub export --session <sessionId> --out ./hub-export --strict
```

- `star-hub` accepts only read-only tokens (`STAR_HUB_INGEST_TOKEN` is rejected with HTTP `403`). Check `star-hub --help`, `star-hub <command> --help`, and `star-hub <command> --schema` for filtering, pagination, and export rules.

## Version Pinning vs. `latest`

- **Pinned version** (recommended for reproducible CI and deployments):
  - `npm install -g @boringparts/star@0.1.0`
  - `npm install -g @boringparts/star-hub@0.1.0`
  - `STAR_HUB_IMAGE=ghcr.io/boringparts/star-hub:0.1.0 docker compose up -d`
- **Track latest**:
  - `npm install -g @boringparts/star`
  - `npm install -g @boringparts/star-hub`
  - `compose.yaml` defaults `STAR_HUB_IMAGE` to `ghcr.io/boringparts/star-hub:latest`.

## Upgrades and Compatibility

- `@boringparts/star`, `@boringparts/star-hub`, and `ghcr.io/boringparts/star-hub` are released together at the same version from the same commit, and can be installed and upgraded independently.
- During `0.x`, bug fixes increment **patch** (`0.1.x`), while new features and breaking changes increment **minor** (`0.x.0`). Compatibility is maintained within the same minor version.
- Before upgrading across minor versions with breaking changes, review [GitHub Releases](https://github.com/boringparts/star/releases) for upgrade ordering and data migration requirements.
- Local clients (`star` CLI and Node.js SDK) verify local IPC protocol compatibility before reusing a running node daemon; when protocols differ, the client reports the mismatch with upgrade or daemon restart guidance rather than interrupting active sessions.

## Agent Skills

Two concise English skills live in [`skills/`](https://github.com/boringparts/star/tree/main/skills) at the repository root (`https://github.com/boringparts/star`):

- [skills/star/SKILL.md](skills/star/SKILL.md) — cross-command guidance for outer callers coordinating `star` sessions (workspace preparation, receipt recovery, interrupt/settlement verification, and worktree handoff).
- [skills/star-hub/SKILL.md](skills/star-hub/SKILL.md) — cross-command guidance for outer callers interpreting Hub snapshots, freshness/absence semantics, and offline exports with `star-hub`.

Key boundaries:

- Both skills are intended for **outer callers / coordinators**: managed subagents running inside a `star` session are blocked from calling `star` or `star-hub` (`STAR_MANAGED`) and must return coordination or Hub lookup requests to the outer caller.
- Single-command usage, defaults, constraints, and JSON schemas live in the installed binaries (`<cli> <command> --help` and `<cli> <command> --schema`).
- Installing `@boringparts/star` or `@boringparts/star-hub` never modifies your agent configuration files automatically. Copy the desired `skills/` directory manually into your agent's skills path if you want automatic discovery or explicit invocation.

## License

[MIT](LICENSE) — Copyright (c) 2026 boringparts.
