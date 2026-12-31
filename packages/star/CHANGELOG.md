# @boringparts/star

## 0.2.2

### Patch Changes

- Keep an OpenCode session busy while a background shell command can still trigger more work. Star delivers the first reply immediately and records each automatic continuation as a separate turn. The CLI and SDK show which turn started the background work. Check the session status before sending another prompt or closing the session.
- Prevent a reconnect from treating an earlier turn's idle event as completion of a newly queued prompt. When you interrupt background work, Star keeps any reply text OpenCode already delivered.

### Upgrading from 0.2.1

Keep your existing state directory and Hub deployment. Upgrade the CLI and any SDK dependencies to 0.2.2. Once active turns and background commands have finished and you have checked any unresolved workers, run `star daemon restart` with the updated CLI.

## 0.2.1

### Patch Changes

- Keep the daemon and active turns running when an owner probe disconnects before the reply. An inconclusive probe no longer permits another daemon to claim the state directory. `star daemon status` reports the local failure count and most recent error code for the current daemon instance.
- Reduce stalls when folding streamed messages by indexing references to transcript content and lookups for gaps. Star adds the indexes when it opens the database. If space runs out during index creation, Star keeps the existing history accessible and retries missing indexes on the next open.
- Enforce the overall deadline for `star wait --timeout-ms` and SDK waits across connection setup, polling and response reads. Timeouts preserve the last complete snapshot without interrupting the turn. If no status arrived, `timedOut` is true and the turn and ID arrays are empty. For `invokeAndWait` and `sendTurnAndWait`, the deadline starts at acceptance and includes session refresh.

### Upgrading from 0.2.0

Keep your existing state directory and Hub deployment. Upgrade the CLI and any SDK dependencies to 0.2.1. Once active turns have finished and any unresolved workers have been checked, run `star daemon restart` with the updated CLI to activate the daemon fixes. The first startup may take longer while Star indexes existing history.

## 0.2.0

### Upgrade & Compatibility Boundaries

- **Coordinated 0.2.0 cutover (Storage Generation `3`, Local IPC `v5`, Archive Protocol `v3`)**: Upgrade the Star Hub Server (`ghcr.io/boringparts/star-hub:0.2.0`), `@boringparts/star@0.2.0`, and `@boringparts/star-hub@0.2.0` together in a clean four-step rollout:
  1. Using `0.1.x`, finish active turns, handle or close managed worktrees, drain pending archive uploads, and stop the `0.1.x` node daemon (`star daemon stop`) and Hub server. Because the default `STAR_STATE_DIR` moved from `<xdgData>/star` to `<xdgData>/star-v3`, running `0.2.0` `star daemon stop` with default paths will not stop a `0.1.x` daemon.
  2. Deploy `ghcr.io/boringparts/star-hub:0.2.0` against a fresh Generation `3` database path (default `STAR_HUB_DB_PATH=/data/hub-v3.sqlite`, leaving existing `/data/hub.sqlite` untouched).
  3. Install `@boringparts/star@0.2.0` against a fresh Generation `3` state directory (default `<xdgData>/star-v3`), and run `star setup --hub-url <url> --token-stdin` if Hub archiving is enabled.
  4. Switch read-only consumers to `@boringparts/star-hub@0.2.0`.
- **No `0.1.x` mixed-version or in-place data migration**: Pointing `STAR_STATE_DIR` at a `0.1.x` (or pre-v3) directory fails read-only without mutating files (`LEGACY_STATE_DIR_UNSUPPORTED` / `STATE_DIR_GENERATION_MISMATCH`). `0.2.0` clients reject `0.1.x` daemons (`PROTOCOL_INCOMPATIBLE`), and `0.2.0` daemons ingest exclusively via `/api/v2/ingest/batch` with `X-Star-Archive-Protocol: 3` (`HUB_PROTOCOL_MISSING` / `HUB_PROTOCOL_MISMATCH` against `0.1.x` Hubs).
- **Non-destructive upgrade**: Upgrading to `0.2.0` does **not** delete or modify existing user workspaces, worktrees, `0.1.x` SQLite databases, or Hub deployments.

### Breaking Changes

- **Storage Generation `3` isolation**:
  - Default `STAR_STATE_DIR` changed from `<xdgData>/star` to `<xdgData>/star-v3` (`$XDG_DATA_HOME/star-v3` or `~/.local/share/star-v3`), storing `star.sqlite`, `tickets.sqlite`, `node-identity.json`, `config.json`, `last-diagnostics.json`, and `<worktreesDir>/.star-worktree-owner.json` at Generation `3`.
  - Local daemon IPC bumped to `LOCAL_IPC_PROTOCOL_VERSION = 5`.
- **Environment variable split (`STAR_HUB_URL` removed) & single ingest Hub model**:
  - Removed `STAR_HUB_URL`, multi-hub `config.json` (`defaultHubUrl` / `hubs`), `star setup --auth-only` (`NodeSetupInput.authOnly`), and `star create`/`invoke --local-only` (`CreateSessionInput.localOnly` / `InvokeInput.localOnly`).

  | Purpose                                    | 0.1.x Configuration                                                 | 0.2.0 Configuration                                                                                    | Notes                                                                                                                                                                                                                                                                                                                                          |
  | ------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Node ingestion (`@boringparts/star`)       | `STAR_HUB_URL` + `STAR_HUB_INGEST_TOKEN` (or `star setup`)          | Paired `STAR_HUB_INGEST_URL` + `STAR_HUB_INGEST_TOKEN` (or `star setup --hub-url <url> --token-stdin`) | `star` ignores `STAR_HUB_READ_*` and `STAR_HUB_URL`. Partial or invalid caller `STAR_HUB_INGEST_*` env pairs fail (`INCOMPLETE_HUB_ENV_PAIR`, `INVALID_HUB_URL`, `INVALID_HUB_INGEST_TOKEN`). Complete conflicting caller pairs degrade the new session or ticket write to `local_only` with `archiveNotice` (`ARCHIVE_DESTINATION_CONFLICT`). |
  | Hub read queries (`@boringparts/star-hub`) | `STAR_HUB_URL` + `STAR_HUB_READ_TOKEN` (or `--hub-url` / `--token`) | `STAR_HUB_READ_URL` + `STAR_HUB_READ_TOKEN` (or `--hub-url` / `--token`)                               | `star-hub` ignores `STAR_HUB_INGEST_*` and `STAR_HUB_URL`; explicit flags never fall back to env vars.                                                                                                                                                                                                                                         |
  - `star setup --no-hub` (`configureNode({ noHub: true })`) pauses Hub reporting (`paused: true`, keeping new sessions and ticket writes `local_only` with zero backfill later) while retaining queued outbox items and locking the original Hub URL until open archived sessions close, retained archived worktrees reach a terminal state (`reclaimed` or terminal `explicit_keep`), and pending outbox items drain (`HUB_SWITCH_BLOCKED` on switch to a different URL; rotating the token for the same URL succeeds immediately).
  - `NodeSetupResult` removed `configuredHubUrls` and `prunedHubUrls`, and added `paused`, `retainedHubUrl`, `pendingOutboxCount`, `activeArchivedSessionIds`, `retainedArchivedWorktreeSessionIds`, and `backfillNote`.

- **Non-overwriting export protection (`EXPORT_DESTINATION_EXISTS`)**: `star export` and `StarClient.exportSession` refuse to write whenever `--out` already contains any reserved artifact (`archive.jsonl`, `transcript.jsonl`, or `attachments`, including 0-byte files, empty directories, or symlinks), failing with `EXPORT_DESTINATION_EXISTS` (`conflict` exit `1` on CLI; `StarClientError` `category: "state_conflict"` on SDK). Unrelated sibling files remain untouched, symlinks in `--out` or its ancestors are rejected, and 0-record exports succeed into clean directories.
- **Removed `json` output aliases & upgraded CLI contract**:
  - Removed `--json`, `--output json` / `--output=json`, and `--schema=*:json` queries (`usageFailure`, exit `2`). Only `structured` (default) and `--output text` remain.
  - `--schema` discovery documents upgraded from `schemaVersion: "6"` to `"7"`. Command examples replaced `shell` with structured `argv` arrays (omitting the executable name) and optional `outputMode`.
  - Runtime output envelopes (`data`, `completion`, `failure`, `usageFailure`, `record`, `streamSuccess`) remain `schemaVersion: "3"`. Invalid flags/options always emit structured `usageFailure` JSON on stderr and exit `2` even with `--output text`; runtime errors follow `--output` (exit `1`).
  - Under `STAR_MANAGED=1` / `true`, `star tickets` subcommands (including `star tickets --help` and `star tickets --schema`, except `star tickets history --turn <turnId>`) are allowed by default; sessions created with `--allow-nested-dispatch` are authorized for nested session control and `star tickets history --turn <turnId>`; `star setup`, `star daemon`, and unauthorized `star` invocations (including top-level `--help` / `--version` / `--schema`) reject with `managedForbidden` JSON (`schemaVersion: "3"`, `code: "MANAGED_RECURSION_FORBIDDEN"`, carrying `recommendedAction`) on stderr and exit `1`.
  - `star logs` in default `structured` mode emits JSONL `record` envelopes (`variant: "milestone"` / `"control"`) and terminates clean runs (including 0 matching events) with one `streamSuccess` envelope; errors preserve already-flushed lines without `streamSuccess`.
- **Removed live Git dirty state & reshaped `DoctorResponse` / `DaemonDiagnostics`**:
  - Removed `workspace.headCommit`, `workspace.dirty`, and SDK type `WorkspaceDirtyState`, along with routine live Git status/dirty polling during turns, `status`, `list`, `transcript`, and `export`.
  - Removed `DoctorResponse.archiveSummary`, `DoctorNodeSummary.daemonRunning` (use top-level `DoctorResponse.daemonRunning`), `DoctorHarnessesSummary.harnesses` (read rows from `DoctorResponse.diagnostics.harnesses`), and SDK types `DoctorArchiveSummary` and `DoctorConfiguredHubEntry`.
  - Updated `DoctorConfigReport` and `DaemonDiagnostics.outbox` to single-hub fields (`hubUrl`, `paused`, `sync`), scoping `pendingCount`, `pendingBytes`, and `ackedCount` strictly to the active `configuredHubUrl` (`0` in `local_only` mode).
- **Replaced unpaginated SDK transcript/ledger methods**: Removed `StarClient.getTranscript`, `StarClient.getSessionTranscript`, and `StarClient.getSessionLedger` (and their unpaginated response types), replacing them with keyset-paginated `StarClient.listTranscript` and `StarClient.listLedger` (default `limit: 50`, max `1000`).
- **Expanded `--request-id` idempotency fingerprint**: `create` and `invoke` request-id canonical fingerprints now include `allowNestedDispatch`.

### Minor Changes

- **Local Markdown ticket graphs (`star tickets` CLI & `@boringparts/star/tickets` SDK)**:
  - Added `@boringparts/star/tickets` subpath export (`createStarTicketsClient({ cwd, stateDir, socketPath, env })`, `StarTicketsError`, `isStarTicketsError`) and `star tickets` command group with 7 operations over hand-authored Markdown ticket files (`star-tickets.json` + YAML frontmatter `id`, `status`, optional `blocked_by`, leading zeros preserved; plain Markdown files without frontmatter are skipped and reported via `skippedMarkdownCount`; missing/non-directory `ticketsDir` errors explicitly; frontmatter missing string `id` rejects read-only without rewriting): `init`, `check`, `list`, `status`, `deps`, `history` (descending `observedAt` order, `--config` or `--graph` or `--turn`), and `sync`.
  - Headless Hub archiving enqueues `ticket_graph_observation` facts into the local outbox only when Hub reporting is active, automatically recording `ticketChangeOrigin` (`{ sessionId, turnId }`) on confirmed written mutations from both ordinary and `--allow-nested-dispatch` managed sessions.
- **Per-session exclusive harness worker processes & nested dispatch (`--allow-nested-dispatch`)**:
  - Every session across `codex`, `agy`, `opencode`, and `mcode` runs in its own exclusive harness worker process; follow-up `star send` turns reuse that session's worker, and `star close --force` / `star kill` stops only that session's worker without affecting concurrent sessions.
  - Added `--allow-nested-dispatch` to `star create` and `star invoke` (`allowNestedDispatch`, default `false`, non-inheritable) for explicit nested session authorization and `dispatchOrigin` provenance archiving.
- **ACP async `config_option_update` readiness & directory catalog cache reuse**:
  - ACP adapters (`agy`, `mcode`) wait for asynchronous `config_option_update` notifications delivering selectable model options before validating or applying model and effort settings, failing explicitly on timeout rather than reporting empty ready catalogs or skipping model selection.
  - Session creation and dispatch reuse valid directory-scoped model catalog cache entries (including unmonitored adapters such as `opencode`), refreshing live only on cache miss, non-ready health, or missing target/effort.
- **Reply delivery status, observation gaps, & append-only `ArchiveFact` outbox**:
  - `Turn`, `TurnSummary`, and `invoke`/`send` results report `replyDeliveryStatus` (`"pending" | "delivered" | "no_reply_body" | "delivery_failed" | "unknown"`), optional `replyDeliveryDetail`, `observationGaps`, and `daemonVersion`.
  - Outbox sync uploads SHA-256 content-addressed `ArchiveFact` envelopes and deduplicated blobs to `POST /api/v2/ingest/batch` with per-fact receipt verification and token redaction in sync diagnostics.
- **Shared worktree leases, reclamation evidence, & terminal `explicit_keep` finalization**:
  - Retained `workspace.baseCommit`, added `workspace.reclamation` (`reclaimedAt`, `commitHash`, `preservedGitRef`), and tracked shared worktree leases (`creatorSessionId`, `activeUserSessionIds`, `worktreeRetainedFinal`, `worktreeRetainedReason`, `worktreeRetainedDetail`).
  - Closing either the creator or a shared session with `star close <sessionId> --keep-worktree` while sibling sessions remain open keeps `keepWorktree: true` with transitional `shared_in_use`, sealing into terminal `explicit_keep` and emitting a terminal `worktree_reclamation` fact once the last active shared session closes.
- **Single-source `recommendedAction`, scoped probes, verbatim stdin, & progressive inspection**:
  - Structured runtime failures (including unsettled `star wait`) carry single-source `recommendedAction`, rendered as `Next:` in `--output text`.
  - Added `--harness <name>` to `star models` (`StarClient.listModels`), cold-cache `unknown` status on `star doctor --no-refresh`, `--prompt-stdin` on `invoke`/`send`, `--timeout-ms` on `star wait`, filtered/paginated `star list`, and progressive inspection commands `star turns`, `star tools`, `star tool`, paginated `star ledger` / `star transcript`, and session-milestone `star logs`.
  - Updated repository agent skill `skills/star/SKILL.md` and refined `--output text` across `models`, `status`, `wait`, `doctor`, `setup`, `tickets`, `quota`, and `list`.

### CLI Script Migration Guide

1. **Follow the 4-step cutover**: Settle and stop `0.1.x` daemons with `0.1.x` before switching to `0.2.0` (`STAR_STATE_DIR` defaults to `<xdgData>/star-v3`); deploy the `0.2.0` Hub on `/data/hub-v3.sqlite` before re-running `star setup`.
2. **Switch env vars & remove deprecated flags**: Replace `STAR_HUB_URL` with paired `STAR_HUB_INGEST_URL` + `STAR_HUB_INGEST_TOKEN` (or `star setup --hub-url <url> --token-stdin`), replace `--local-only` with `star setup --no-hub`, and remove `--auth-only`, `--json`, `--output json`, and `--schema=*:json`.
3. **Update `--schema` readers to v7 & consume `recommendedAction`**: Read examples from `examples[].argv` instead of `shell`; keep runtime JSON envelope parsers on `schemaVersion: "3"`, reading `data.recommendedAction` on failures and JSONL `record` + `streamSuccess` frames from `star logs`.
4. **Update `doctor` & SDK consumers**: Read harnesses from `diagnostics.harnesses`, Hub sync state from `diagnostics.outbox`, and daemon liveness from top-level `daemonRunning`; replace `getTranscript`/`getSessionTranscript`/`getSessionLedger` with `listTranscript`/`listLedger`; use `createStarTicketsClient` from `@boringparts/star/tickets`.
5. **Use fresh export directories**: Point each `star export` invocation at a directory without existing `archive.jsonl`, `transcript.jsonl`, or `attachments`.

## 0.1.1

### Patch Changes

- Publish this package independently using npm trusted publishing. Remove the bundled README. No runtime changes.

## 0.1.0

### Minor Changes

- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
- Introduce the `star` CLI, local node daemon, and programmatic Node.js SDK (`@boringparts/star` and `@boringparts/star/client`) for orchestrating local coding-harness sessions (`codex`, `agy`, `opencode`, `mcode`) with standalone local execution by default and optional Star Hub archiving via `star setup`.
