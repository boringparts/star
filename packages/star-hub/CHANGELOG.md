# @boringparts/star-hub

## 0.2.0

### Upgrade & Compatibility Boundaries

- **Coordinated 0.2.0 cutover**: Upgrade the Star Hub Server (`ghcr.io/boringparts/star-hub:0.2.0`), `@boringparts/star-hub@0.2.0`, and `@boringparts/star@0.2.0` together in one coordinated switch. Restart the `0.2.0` Hub Server before running `0.2.0` `star-hub` queries.
- **No 0.1.x mixed-version or legacy data compatibility**: `0.2.0` does not maintain runtime compatibility with `0.1.x` Hub API responses, removed CLI flags, or legacy environment variables, and provides no mixed-version fallback or automated migration scripts.
- **Non-destructive upgrade**: Upgrading to `0.2.0` does **not** delete or alter existing Hub databases, archived records, workspaces, or deployments.

### Breaking Changes

- **Environment variable split (`STAR_HUB_URL` removed)**: `star-hub` now reads `STAR_HUB_READ_URL` and `STAR_HUB_READ_TOKEN` (alongside `--hub-url` and `--token`) and ignores `STAR_HUB_URL` and `STAR_HUB_INGEST_*` without warning or fallback. See the `@boringparts/star` `0.2.0` CHANGELOG for the complete environment variable migration mapping.
- **Non-overwriting export protection (`EXPORT_DESTINATION_EXISTS`)**: `star-hub export` refuses destinations that already contain `transcript.jsonl` or `attachments` (including 0-byte files, empty directories, or symlinks), exiting `1` with `requestFailed` (`code: "EXPORT_DESTINATION_EXISTS"`). No overwrite option is provided; select a new directory or remove prior export artifacts first. Unrelated sibling files remain intact, and 0-record filtered exports still succeed into non-conflicting directories.
- **Compact `session` and `turn` overviews (inline arrays & slice flags removed)**:
  - `star-hub session <sessionId>` and `star-hub turn <turnId>` no longer accept `--limit` or `--cursor` (passing them exits `2` as `usageFailure`) and no longer embed `turns`, `toolCalls`, `transcriptEntries`, `milestones`, `usageLedger`, `transcriptEntriesTotalCount`, or `nextTranscriptCursor`.
  - `session <sessionId>` returns `session`, optional `nodeLastHeartbeatAt`, compact `latestTurn` (`TurnSummary`), `turnsCount`, and aggregate record/gap counts (`toolCallsCount`, `transcriptEntriesCount`, `transcriptGapsCount`, `milestonesCount`, `usageLedgerCount`).
  - `turn <turnId>` replaces the full `session` object with static `sessionContext` (omitting `summaryStatus`, `latestTurnId`, and `latestTurnStatus` so inspecting an earlier turn never mixes in later-turn state), `nodeLastHeartbeatAt`, the single `turn`, and per-turn counts.
- **Removed `json` output aliases & upgraded CLI contract**:
  - Removed `--json`, `--output json` / `--output=json`, and `--schema=*:json` queries (`usageFailure`, exit `2`). Only `structured` (default) and `--output text` remain.
  - `--schema` discovery documents upgraded from `"6"` to `"7"`; command `examples[]` now provide `argv` arrays (without `"star-hub"`) and optional `outputMode`, removing `shell` (while `--help` projects shell-specific examples).
  - Runtime JSON envelopes remain `schemaVersion: "3"`. Invalid options always emit structured `usageFailure` JSON on stderr (exit `2`) even with `--output text`; `STAR_MANAGED=1` / `true` rejects every invocation (including `--help`, `--version`, `--schema`, and `--output text`) before option parsing with fixed `structured` `managedForbidden` JSON (`schemaVersion: "3"`, `code: "MANAGED_RECURSION_FORBIDDEN"`) on stderr and exit `1`.
- **Removed live Git dirty fields from workspace snapshots**: Removed `workspace.headCommit` and `workspace.dirty`; kept `workspace.baseCommit` and added optional historical `workspace.reclamation` (`reclaimedAt`, `commitHash`, `preservedGitRef`) for reclaimed worktrees.

### Minor Changes

- **Progressive archived inspection commands**:
  - Added `star-hub turns <sessionId> [--limit <n>] [--cursor <c>]` returning compact `TurnSummary` pages without inline prompt/result bodies.
  - Added `star-hub logs <id> [--tail <n>] [--after-seq <seq>]` for archived-only milestone replay in ascending `sequence` order (including null-`turnId` `session.created` / `session.closed` milestones on session queries; `--follow` is not supported on `star-hub` and exits `2`). In default `structured` mode, emits JSONL `record` envelopes (`variant: "milestone"`) followed by one `streamSuccess` envelope on normal completion (including 0 matching records); errors leave already-written lines intact without `streamSuccess`. Inspect schemas via `--schema=records:structured` and `--schema=wire:structured`.
  - Added `star-hub ledger <id> [--limit <n>] [--cursor <c>]` returning paginated `UsageLedgerEntry` rows and per-page linked `quotaSnapshots`.
  - Added `star-hub tools <id> [--limit <n>] [--cursor <c>]` (with cross-page/cross-turn `childToolCallIds`) and `star-hub tool <id> <toolCallId>` (enforcing `TOOL_CALL_TURN_MISMATCH` on turn scope and reporting verified `input`, `output`, `result`, `transcriptEntryIds`, `relatedEntries`, and explicit gap/truncation/unlinked states).
  - Added `star-hub transcript <id> [--limit <n>] [--cursor <c>]` returning ordered `TranscriptEntryIndex` pages (with summary metadata while omitting full `contentText`, `nativePayload`, `turns`, and `toolCalls`); drill down with `star-hub entry <entryId>` and `star-hub attachment <attachmentId> --out <file>`.
- **Refined text output & Skill guidance**: Distinguished `summary=` vs `latestTurn=` in `sessions` text output, clarified `lastHeartbeatAt` / `catalogObservedAt` / `diagnosticsObservedAt` / `observedAt` labels in `nodes` / `node`, added `NextCursor:` lines to paginated text outputs, and updated `skills/star-hub/SKILL.md`.

### CLI Script Migration Guide

1. **Remove `--json`, `--output json`, and `--schema=*:json`**: Use default `--output structured` (or omit `--output`) for JSON, `--output text` for human text, and `:structured` for schema queries.
2. **Update `--schema` readers to v7 & keep wire parsers on v3**: Read command examples from `examples[].argv` instead of `shell`, while continuing to decode runtime JSON envelopes with `schemaVersion: "3"`.
3. **Switch from `session` / `turn` inline arrays to drill-down commands**: Inspect overviews via `session` / `turn`, then paginate explicitly with `turns`, `ledger`, `tools`, `tool`, and `transcript` (default `limit` `50`, passing `nextCursor` verbatim to `--cursor`).
4. **Use unified JSONL parsing for `logs` & structured stderr for guards**: Expect `STAR_MANAGED=1` (`managedForbidden`, exit `1`) and invalid options (`usageFailure`, exit `2`) to emit `schemaVersion: "3"` structured JSON on stderr even with `--output text`; read `star-hub logs` line-by-line identically to `star logs` for `kind: "record"` items and final `kind: "streamSuccess"`.
5. **Switch env vars & export destinations**: Pass `STAR_HUB_READ_URL` + `STAR_HUB_READ_TOKEN` (see `@boringparts/star` `0.2.0` CHANGELOG) and point each `star-hub export` run at a directory without existing `transcript.jsonl` or `attachments`.

## 0.1.1

### Patch Changes

- Publish this package independently using npm trusted publishing. Remove the bundled README. No runtime changes.

## 0.1.0

### Minor Changes

- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
- Introduce the standalone read-only `star-hub` CLI for querying archived node catalogs, quotas, sessions, transcripts, and usage ledgers from a Star Hub and exporting portable offline JSONL bundles without a local `star` daemon or coding harnesses.
