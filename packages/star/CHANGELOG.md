# @boringparts/star

## 0.2.0

### Upgrade & Compatibility Boundaries

- **Coordinated 0.2.0 cutover**: Upgrade the Star Hub Server (`ghcr.io/boringparts/star-hub:0.2.0`), `@boringparts/star@0.2.0`, and `@boringparts/star-hub@0.2.0` together in a single coordinated rollout. Deploy and restart the `0.2.0` Hub Server, stop or restart any running local node daemon (`star daemon stop` or `star daemon restart`; `0.2.0` clients reject `0.1.x` running daemons with `PROTOCOL_INCOMPATIBLE`), and switch caller automation scripts together.
- **No 0.1.x mixed-version or legacy data compatibility**: `0.2.0` intentionally replaces `0.1.x` CLI output modes, schema discovery contracts, environment variable resolution, and query payloads. Mixed `0.1.x`/`0.2.0` components, runtime fallbacks to removed env vars or CLI flags, and automatic cross-version data migration scripts are not provided.
- **Non-destructive upgrade**: Upgrading to `0.2.0` does **not** delete or modify existing user workspaces, worktrees, SQLite databases, or Hub deployments.

### Breaking Changes

- **Environment variable split (`STAR_HUB_URL` removed)**: `STAR_HUB_URL` is no longer read, detected, or warned about. Ingestion and read configuration are now strictly separated across the two CLIs and can coexist in the same terminal without affecting each other:

  | Purpose                                    | 0.1.x Configuration                                                 | 0.2.0 Configuration                                                                                                       | Notes                                                                                                                                                          |
  | ------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Node ingestion (`@boringparts/star`)       | `STAR_HUB_URL` + `STAR_HUB_INGEST_TOKEN` (or `star setup`)          | Paired `STAR_HUB_INGEST_URL` + `STAR_HUB_INGEST_TOKEN` (or `star setup --hub-url <url> --token-stdin`, or `--local-only`) | `star` ignores `STAR_HUB_READ_*` and `STAR_HUB_URL`; partial env pairs fail with `INCOMPLETE_HUB_ENV_PAIR` unless overridden by saved setup or `--local-only`. |
  | Hub read queries (`@boringparts/star-hub`) | `STAR_HUB_URL` + `STAR_HUB_READ_TOKEN` (or `--hub-url` / `--token`) | `STAR_HUB_READ_URL` + `STAR_HUB_READ_TOKEN` (or `--hub-url` / `--token`)                                                  | `star-hub` ignores `STAR_HUB_INGEST_*` and `STAR_HUB_URL`; explicit flags never fall back to env vars.                                                         |

- **Non-overwriting export protection (`EXPORT_DESTINATION_EXISTS`)**: `star export` and `StarClient.exportSession` now refuse to write whenever `--out` already contains `transcript.jsonl` or `attachments` (including 0-byte files, empty directories, or symlinks), failing with `EXPORT_DESTINATION_EXISTS` (`conflict` exit `1` on CLI; `StarClientError` with `category: "state_conflict"` on SDK). No overwrite flag is provided—choose a new output directory or move/remove prior export artifacts first. Unrelated sibling files remain untouched, symlinks in `--out` or its ancestors are still rejected, and 0-record exports continue to succeed into non-conflicting directories (`--strict` validates locally exported records only and does not prove Hub archive confirmation).
- **Removed `json` output aliases & upgraded CLI contract**:
  - Removed `--json`, `--output json` / `--output=json`, and `--schema=*:json` queries; passing them now fails option parsing (`usageFailure`, exit `2`). Only `structured` (the default, equivalent to `--output structured`) and `--output text` remain.
  - `--schema` discovery documents upgraded from `schemaVersion: "6"` to `"7"`. Command examples in `<cmd> --schema` replaced the `shell` string field with structured `argv` arrays (omitting the executable name) and optional `outputMode`, while `--help` projects shell-appropriate examples automatically.
  - Runtime output envelopes (`data`, `completion`, `failure`, `usageFailure`, `record`, `streamSuccess`) remain `schemaVersion: "3"`. For streaming `star logs`, `--schema=success:structured` describes stream delivery only; inspect item schemas with `--schema=records:structured` and full JSONL frames with `--schema=wire:structured`.
  - Invalid flags or options always emit structured `usageFailure` JSON (`schemaVersion: "3"`) on stderr and exit `2` even when `--output text` is passed; runtime/business errors follow the selected `--output` mode (exit `1`).
  - Under `STAR_MANAGED=1` / `true`, all invocations (including `--help`, `--version`, `--schema`, and `--output text`) reject before option parsing with fixed `structured` `managedForbidden` JSON (`schemaVersion: "3"`, `code: "MANAGED_RECURSION_FORBIDDEN"`) on stderr and exit `1`.
  - `star logs` in default `structured` mode emits line-delimited `record` envelopes (`variant: "milestone"` / `"control"`) and terminates clean runs (including 0 matching events) with one `streamSuccess` envelope; errors preserve already-flushed lines without `streamSuccess`, allowing the same JSONL line reader to consume both `star logs` and `star-hub logs`.
- **Removed live Git dirty state from workspace payloads**: Removed `workspace.headCommit` and `workspace.dirty` from `workspace` payloads (and the corresponding dirty-state properties from SDK `Workspace` types), along with routine live Git status/dirty polling during turns, `status`, `list`, `transcript`, and `export`. Inspect live repository edits and commits directly with native `git` in `workspace.effectiveCwd` / `worktreePath`.
- **Replaced unpaginated SDK transcript/ledger methods**: `StarClient.getSessionLedger` and `StarClient.getSessionTranscript` (and their unpaginated response types) are replaced by keyset-paginated `StarClient.listLedger` and `StarClient.listTranscript` (default `limit: 50`, max `1000`).

### Minor Changes

- **Scoped catalog probing & cold-cache diagnostics**:
  - Added `--harness <name>` to `star models` and `harness` to `StarClient.listModels` to probe and return only the selected harness without launching other harness binaries or overwriting other harnesses in an existing full catalog snapshot; scoped queries do not count as a full snapshot.
  - `star doctor --no-refresh` and `StarClient.doctor({ refresh: false })` now report `overallStatus: "unknown"` (`ok: false`, `snapshotStatus: "missing_cold_cache"`) when the daemon is running with no full directory snapshot and no blocking fault (`unhealthy` remains reserved for confirmed blocking faults or a stopped daemon).
- **Verbatim stdin prompts & bounded waits**:
  - `star invoke` and `star send` now support `--prompt-stdin` (mutually exclusive with `--prompt` / `-p`, exactly one required), preserving raw UTF-8 stdin verbatim (including leading/trailing whitespace and newlines) while producing the same `--request-id` idempotency digest across `-p` and `--prompt-stdin`.
  - Added `--timeout-ms <ms>` to `star wait` (not `invoke` or `send`): timeouts exit `1` with `satisfied: false`, `timedOut: true`, `pendingTurnIds`, and `turns` without interrupting active turns.
- **Derived worktree reclamation evidence**: Kept `workspace.baseCommit` as the creation baseline and added optional historical `workspace.reclamation` (`reclaimedAt`, `commitHash`, `preservedGitRef`) to `workspace` objects (SDK `Workspace`), `close` receipts, and `gc` (`reclaimedWorktrees`) when clean derived worktrees are reclaimed while preserving unmerged commits via an existing local branch ref (`refs/heads/*`) or `refs/star/sessions/<sessionId>`.
- **Local filtering & progressive inspection commands**:
  - `star list` now exposes `--harness`, `--status` (session summary statuses `created`, `running`, `stopping`, `unknown`, `idle`, `failed`, `interrupted`, `lost`, `closed`, `aborted`; turn-only statuses like `completed` reject with `usageFailure` exit `2`), `--limit` (default `50`, max `1000`), and `--cursor`, automatically includes closed/aborted sessions when querying `--status closed` or `--status aborted`, and clearly distinguishes session `summaryStatus` from `latestTurnStatus`.
  - Added `star turns <sessionId>` (`StarClient.listTurns`) returning compact `TurnSummary` pages without inline prompt/result bodies.
  - Added `star tools <id>` (`StarClient.listToolCalls`) with parent/child links across pages and turns, and `star tool <id> <toolCallId>` (`StarClient.getToolCall`) enforcing `(sessionId, turnId, toolCallId)` ownership (`TOOL_CALL_TURN_MISMATCH`), returning verified `input`, `output`, `result`, `transcriptEntryIds`, and `relatedEntries`, and explicitly reporting `present`, `empty`, `partial`, `truncated`, `gap`, `entry_not_found`, and `unlinked` states without adjacent-entry inference.
  - Updated `star ledger <id>` (`StarClient.listLedger`) and `star transcript <id> [--turn <turnId>]` (`StarClient.listTranscript`) for opaque keyset cursor pagination across sessions or turns, and aligned `star logs <id>` session queries to include null-`turnId` session milestones (`session.created`, `session.closed`).
  - Refined `--output text` across `status`, `wait`, `doctor`, `quota`, `list`, and paginated commands (`NextCursor:`) and updated `skills/star/SKILL.md`.

### CLI Script Migration Guide

1. **Remove `--json`, `--output json`, and `--schema=*:json`**: Omit `--output` (or pass `--output structured`) for machine-readable JSON, pass `--output text` for human output, and replace `:json` schema queries with `:structured`.
2. **Update `--schema` consumers to v7**: Read command example arguments from `examples[].argv` (prepend `star` if executing) instead of the removed `shell` field. Keep runtime JSON envelope parsers on `schemaVersion: "3"`.
3. **Expect fixed structured rejections & unified JSONL `logs`**: Parse `stderr` as `schemaVersion: "3"` JSON for `STAR_MANAGED=1` (`managedForbidden`, exit `1`) and invalid options (`usageFailure`, exit `2`) regardless of `--output text`; read `star logs` line-by-line for `kind: "record"` items and verify final `kind: "streamSuccess"` (present on empty 0-record streams, absent on errors).
4. **Adapt export automation**: Write each `star export` invocation to a fresh `--out` directory instead of relying on overwriting previous `transcript.jsonl` / `attachments`.

## 0.1.1

### Patch Changes

- Publish this package independently using npm trusted publishing. Remove the bundled README. No runtime changes.

## 0.1.0

### Minor Changes

- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
- Introduce the `star` CLI, local node daemon, and programmatic Node.js SDK (`@boringparts/star` and `@boringparts/star/client`) for orchestrating local coding-harness sessions (`codex`, `agy`, `opencode`, `mcode`) with standalone local execution by default and optional Star Hub archiving via `star setup`.
