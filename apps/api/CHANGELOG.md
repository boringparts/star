# @star/api

## 0.2.0

### Upgrade & Compatibility Boundaries

- **Coordinated 0.2.0 cutover**: Deploy `ghcr.io/boringparts/star-hub:0.2.0` (`@star/api@0.2.0`) alongside `@boringparts/star@0.2.0` and `@boringparts/star-hub@0.2.0`. Restart the Hub Server with `0.2.0` before resuming node ingestion or serving `0.2.0` `star-hub` queries.
- **No 0.1.x API or schema compatibility**: `0.2.0` removes inline history arrays and transcript pagination parameters from `session` and `turn` detail responses and removes `workspace.headCommit` / `workspace.dirty`. Mixed `0.1.x`/`0.2.0` client-server deployments are unsupported.
- **Non-destructive upgrade**: Upgrading to `0.2.0` does **not** delete or reset existing Hub volumes, SQLite databases, or deployments; new SQLite columns and indexes are added lazily on startup.
- **Environment variables**: The Hub server continues to use `STAR_HUB_INGEST_TOKEN`, `STAR_HUB_READ_TOKEN`, `STAR_HUB_DB_PATH`, `PORT`, and `HOST`. Client-side `STAR_HUB_URL` was split into `STAR_HUB_INGEST_URL` and `STAR_HUB_READ_URL`—see the `@boringparts/star` `0.2.0` CHANGELOG for the full client migration mapping.

### Breaking Changes

- **Slim `GET /api/v1/sessions/:sessionId` & `GET /api/v1/turns/:turnId` responses**:
  - Removed query slice parameters (`cursor`, `limit`) from both endpoints (neither endpoint accepts pagination query parameters).
  - Removed embedded `turns`, `toolCalls`, `transcriptEntries`, `milestones`, `usageLedger`, `transcriptEntriesTotalCount`, and `nextTranscriptCursor` fields from both responses.
  - `GET /api/v1/sessions/:sessionId` (`HubSessionDetailResponse`) now returns `session`, optional `nodeLastHeartbeatAt`, optional `latestTurn` (`TurnSummary`), `turnsCount`, and `HubRecordCounts` (`toolCallsCount`, `transcriptEntriesCount`, `transcriptGapsCount`, `milestonesCount` including null-`turnId` session milestones, `usageLedgerCount`).
  - `GET /api/v1/turns/:turnId` (`HubTurnDetailResponse`) replaces the full `session` object with static `sessionContext` (`HubTurnSessionContext`, omitting `summaryStatus`, `latestTurnId`, and `latestTurnStatus` so earlier-turn reads never surface later-turn state), optional `nodeLastHeartbeatAt`, `turn`, and per-turn `HubRecordCounts`.
- **Removed live Git dirty fields from persisted & returned `workspace` objects**: `workspace.headCommit` and `workspace.dirty` are no longer persisted or emitted; `workspace.baseCommit` is retained and optional historical `workspace.reclamation` (`reclaimedAt`, `commitHash`, `preservedGitRef`) is persisted in `hub_sessions` and returned on reclaimed sessions.

### Minor Changes

- **New paginated read & milestone endpoints** (authenticated with `STAR_HUB_READ_TOKEN`, default `limit: 50`, max `1000` with `1..1000` bounds and strict scope-bound keyset cursors):
  - `GET /api/v1/sessions/:sessionId/turns` (`TurnsPageResponse` with `TurnSummary` items in ascending `turnSeq` order).
  - `GET /api/v1/sessions/:sessionId/milestones` (includes null-`turnId` session milestones) and `GET /api/v1/turns/:turnId/milestones` (`HubMilestonesListResponse` with `tail` / `afterSeq` filtering and `hasMore` / `nextAfterSeq` continuation).
  - `GET /api/v1/sessions/:sessionId/ledger` and `GET /api/v1/turns/:turnId/ledger` (`LedgerPageResponse` with per-page linked `quotaSnapshots`).
  - `GET /api/v1/sessions/:sessionId/tools` and `GET /api/v1/turns/:turnId/tools` (`ToolsPageResponse` with cross-page/cross-turn `childToolCallIds`).
  - `GET /api/v1/sessions/:sessionId/tool?toolCallId=...` and `GET /api/v1/turns/:turnId/tool?toolCallId=...` (`ToolCallDetailResponse` with strict ownership verification, `409 TOOL_CALL_TURN_MISMATCH` on cross-turn queries, and evidence-only `input`/`output`/`result`/`transcriptEntryIds`/`relatedEntries`).
  - `GET /api/v1/sessions/:sessionId/transcript` and `GET /api/v1/turns/:turnId/transcript` (`TranscriptPageResponse` with ordered `TranscriptEntryIndex` summaries, omitting inline `contentText`, `nativePayload`, `turns`, and `toolCalls`).
- **Storage indexing & timestamp ordering**: Added `started_at_ms` backfill and composite keyset pagination indexes on `hub_tool_calls` and `hub_usage_ledger`.

## 0.1.1

### Patch Changes

- The Hub image now checks `/healthz` on the configured port. Standalone Docker containers and Compose deployments share the same health check.

## 0.1.0

### Minor Changes

- Introduce the self-hosted Hub Server container image (`ghcr.io/boringparts/star-hub:0.1.0` and `:latest` for `linux/amd64` and `linux/arm64`) with standalone `compose.yaml` deployment, separate `STAR_HUB_INGEST_TOKEN` and `STAR_HUB_READ_TOKEN` bearer tokens, and persistent session archival, query, and offline export APIs.
- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
