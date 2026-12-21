# @boringparts/star-hub

## 0.2.0

### Upgrade & Compatibility Boundaries

- **Coordinated 0.2.0 cutover (`/api/v2`, Archive Protocol `v3`, `hub-v3.sqlite`)**: Upgrade the Star Hub Server (`ghcr.io/boringparts/star-hub:0.2.0` on a fresh Generation `3` database, default `/data/hub-v3.sqlite`), `@boringparts/star@0.2.0`, and `@boringparts/star-hub@0.2.0` together. `star-hub@0.2.0` targets `/api/v2/*` exclusively and verifies `X-Star-Archive-Protocol: 3` on every HTTP response before decoding bodies, failing with `PROTOCOL_INCOMPATIBLE` against `0.1.x` Hub servers.
- **No `0.1.x` mixed-version or legacy data compatibility**: `0.2.0` does not maintain runtime compatibility with `0.1.x` Hub `/api/v1/*` endpoints, `0.1.x` `transcript.jsonl` export schemas, removed CLI flags, or `STAR_HUB_URL`, and provides no automatic migration scripts.
- **Non-destructive upgrade**: Upgrading to `0.2.0` does **not** delete or alter existing Hub databases, archived records, workspaces, or deployments.

### Breaking Changes

- **Hub Archive Protocol `v3` & `/api/v2` wire cutover**: All queries and exports now call `/api/v2/*` endpoints and require exact `X-Star-Archive-Protocol: 3` response headers (failing with `PROTOCOL_INCOMPATIBLE` when missing or mismatched).
- **Independent read-only Hub environment configuration**: `star-hub` configures Hub connections independently of node archival settings using `STAR_HUB_READ_URL` and `STAR_HUB_READ_TOKEN` (alongside explicit `--hub-url` and `--token`), ignoring `STAR_HUB_INGEST_*` and removed `STAR_HUB_URL`.
- **v2 `archive.jsonl` export format & non-overwriting protection (`EXPORT_DESTINATION_EXISTS`)**:
  - `star-hub export` now streams `GET /api/v2/export/execution` into **`archive.jsonl`** (`schemaVersion: 2` multi-record NDJSON, `exportKind: "execution_window"`) + `attachments/` and returns `ArchiveExportOutput` (`archivePath`, `exportKind`, `recordsCount`, `recordCountsByType`, `gapsCount`, `complete`, attachment summaries), removing `transcript.jsonl` and `transcriptPath`.
  - Both `star-hub export` and `star-hub tickets export` refuse `--out` whenever any reserved artifact already exists (`archive.jsonl`, `transcript.jsonl`, or `attachments`, including 0-byte files, empty directories, or symlinks), exiting `1` with `EXPORT_DESTINATION_EXISTS`.
  - `--from` and `--to` require ISO-8601 timestamps with an explicit timezone offset (`Z` or `±HH:MM`), require `from <= to`, and match each fact's original `observedAt` (inclusive) rather than Hub `receivedAt`.
  - `--strict` validates execution and ticket completeness (rejecting gaps, incomplete turns/tool calls, `delivery_failed`/`unknown` replies, `lost`/`unknown` turns, and unarchived referenced write turns on `--include-write-turns`) in staging before committing files (`EXPORT_INCOMPLETE`).
- **Compact `session` and `turn` overviews (inline arrays & slice flags removed)**:
  - `star-hub session <sessionId>` and `star-hub turn <turnId>` no longer accept `--limit` or `--cursor` (`usageFailure`, exit `2`) and no longer embed `turns`, `toolCalls`, `transcriptEntries`, `milestones`, `usageLedger`, `transcriptEntriesTotalCount`, or `nextTranscriptCursor`.
  - `session <sessionId>` returns `session` (including `allowNestedDispatch` and optional `dispatchOrigin`), optional `nodeLastHeartbeatAt`, compact `latestTurn`, `turnsCount`, and aggregate record/gap counts (`toolCallsCount`, `transcriptEntriesCount`, `transcriptGapsCount`, `milestonesCount`, `usageLedgerCount`).
  - `turn <turnId>` replaces the full `session` object with static `sessionContext`, `nodeLastHeartbeatAt`, the single `turn` (including `replyDeliveryStatus`, `replyDeliveryDetail`, `observationGaps`, `daemonVersion`, `dispatchOrigin`), and per-turn counts.
- **Removed `json` output aliases & upgraded CLI contract**:
  - Removed `--json`, `--output json` / `--output=json`, and `--schema=*:json` queries (`usageFailure`, exit `2`). Only `structured` (default) and `--output text` remain.
  - `--schema` discovery documents upgraded from `"6"` to `"7"`; command `examples[]` now provide `argv` arrays (without `"star-hub"`) and optional `outputMode`, removing `shell`.
  - Runtime JSON envelopes remain `schemaVersion: "3"`. Invalid options always emit structured `usageFailure` JSON on stderr (exit `2`) even with `--output text`; `STAR_MANAGED=1` / `true` rejects every invocation (including `--help`, `--version`, `--schema`, and `--output text`) before option parsing with fixed `structured` `managedForbidden` JSON (`schemaVersion: "3"`, `code: "MANAGED_RECURSION_FORBIDDEN"`, carrying `recommendedAction`) on stderr and exit `1`.
- **Removed live Git dirty fields from workspace snapshots**: Removed `workspace.headCommit` and `workspace.dirty`; retained `workspace.baseCommit`, added optional historical `workspace.reclamation` (`reclaimedAt`, `commitHash`, `preservedGitRef`), and added shared worktree lease and retention fields (`creatorSessionId`, `activeUserSessionIds`, `worktreeRetainedFinal`, `worktreeRetainedReason`, `worktreeRetainedDetail`).

### Minor Changes

- **Archived ticket-graph queries & exports (`star-hub tickets`)**:
  - `star-hub tickets graphs`: lists archived ticket graphs and per-replica summaries.
  - `star-hub tickets list <ticketGraphId>`: lists latest per-replica ticket heads (`status`, `blockedBy`, `fileState`, `historyState`, `absentInLatestManifest`, `latestObservationFactId`).
  - `star-hub tickets history`: queries ticket history across graphs, tickets, nodes, replicas, operations, time windows, or write-origin `--session` / `--turn`, ordered **descending** by original `observedAt` then `factId` (newest first, single `factId` identifier).
  - `star-hub tickets observation <factId>`: inspects a single `ticket_graph_observation` fact (`manifestTicketIds`, `gaps`, `ticketChangeOrigin`, `items`, optional `--include-content`).
  - `star-hub tickets export --out <dir>`: exports `ticket_window` (`ticket_graph_observation` and `ticket_change` records) or `ticket_graph` with `--graph <ticketGraphId> --include-write-turns` (bundling complete graph history plus deduplicated confirmed write-origin turns, transcripts, inline attachments, and sparse usage/quota records; invalid `--include-write-turns` flag combinations are rejected locally at the CLI contract layer with exit `2`).
- **Execution fact stream, nested dispatch provenance, & historical quotas**:
  - Added `star-hub execution-events` returning archived execution facts (`session_state`, `worktree_reclamation` including terminal `explicit_keep`, `turn_observation`, `milestone`, `tool_call_observation`, `transcript_entry`, `usage_ledger`, `quota_snapshot`) in ascending `observedAt` order with per-`factType` semantic summaries in `--output text`.
  - Added `star-hub dispatched <sessionId|turnId>` listing child sessions and turns dispatched by a parent session or turn (`dispatchOrigin`, reporting `childArchived`).
  - Added `star-hub quotas` listing historical advisory quota snapshots in ascending `observedAt` order.
  - Added `--turn <turnId>` filtering to `star-hub export`.
- **Progressive archived inspection commands**:
  - Added `star-hub turns <sessionId>`, static archived milestone replay `star-hub logs <id>` (JSONL `record` + `streamSuccess` frames in default `structured` mode), paginated `star-hub ledger <id>`, `star-hub tools <id>`, `star-hub tool <id> <toolCallId>`, and `star-hub transcript <id>` (drilling down via `star-hub entry <entryId>` and `star-hub attachment <attachmentId> --out <file>`).
- **Single-source `recommendedAction`, token redaction, & Skill guidance**:
  - All structured failure payloads include single-source `recommendedAction` (rendered as `Next:` in `--output text`), active read bearer tokens are redacted (`[REDACTED]`) from diagnostic messages, and repository agent skill `skills/star-hub/SKILL.md` was updated.

### CLI Script Migration Guide

1. **Switch env vars & flags**: Replace `STAR_HUB_URL` with `STAR_HUB_READ_URL` + `STAR_HUB_READ_TOKEN` (or `--hub-url` / `--token`), and remove `--json`, `--output json`, and `--schema=*:json`.
2. **Update `--schema` readers to v7 & consume `recommendedAction`**: Read command examples from `examples[].argv` instead of `shell`, keep runtime JSON envelope parsers on `schemaVersion: "3"`, and read `data.recommendedAction` on failures.
3. **Switch from `session` / `turn` inline arrays to drill-down commands**: Inspect overviews via `session` / `turn`, then paginate explicitly with `turns`, `ledger`, `tools`, `tool`, `transcript`, `execution-events`, `dispatched`, and `tickets`.
4. **Update `export` consumers for `archive.jsonl` v2**: Read `archivePath` (`archive.jsonl`, `schemaVersion: 2`, `recordType`-tagged NDJSON) instead of `transcriptPath` (`transcript.jsonl`), pass explicit timezone offsets (`Z` or `±HH:MM`) on `--from`/`--to`, and target directories without existing `archive.jsonl`, `transcript.jsonl`, or `attachments`.
5. **Use unified JSONL parsing for `logs` & structured stderr for guards**: Parse `STAR_MANAGED=1` (`managedForbidden`, exit `1`) and invalid options (`usageFailure`, exit `2`) as `schemaVersion: "3"` JSON on stderr; read `star-hub logs` line-by-line for `kind: "record"` items and final `kind: "streamSuccess"`.

## 0.1.1

### Patch Changes

- Publish this package independently using npm trusted publishing. Remove the bundled README. No runtime changes.

## 0.1.0

### Minor Changes

- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
- Introduce the standalone read-only `star-hub` CLI for querying archived node catalogs, quotas, sessions, transcripts, and usage ledgers from a Star Hub and exporting portable offline JSONL bundles without a local `star` daemon or coding harnesses.
