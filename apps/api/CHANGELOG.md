# @star/api

## 0.2.0

### Upgrade & Compatibility Boundaries

- **Coordinated 0.2.0 cutover (`/api/v2`, Archive Protocol `v3`, Generation `3` storage)**: Deploy `ghcr.io/boringparts/star-hub:0.2.0` (`@star/api@0.2.0`) alongside `@boringparts/star@0.2.0` and `@boringparts/star-hub@0.2.0`. Stop `0.1.x` nodes and Hub first, start the `0.2.0` Hub Server against a fresh Generation `3` database path, then start `0.2.0` nodes and `star-hub` readers.
- **Default `STAR_HUB_DB_PATH` changed to `/data/hub-v3.sqlite` with read-only legacy guard**: The default database path in `server.ts`, `Dockerfile`, and `compose.yaml` moved from `/data/hub.sqlite` to `/data/hub-v3.sqlite`. Existing `/data` volumes keep prior `0.1.x` `/data/hub.sqlite` files completely untouched while `0.2.0` initializes `/data/hub-v3.sqlite`. If a deployment explicitly overrides `STAR_HUB_DB_PATH` to point at a `0.1.x` (or non-v3) SQLite file (for example in an existing custom `compose.yaml`), startup fails fast without modifying the file (`LEGACY_HUB_STORAGE_UNSUPPORTED` / `HUB_STORAGE_GENERATION_MISMATCH`)—update `STAR_HUB_DB_PATH` to a fresh path such as `/data/hub-v3.sqlite`.
- **No `0.1.x` API compatibility or automatic data migration**: All `/api/v1/*` routes and top-level `GET /diagnostics` have been removed (`404 NOT_FOUND`) and replaced by `/api/v2/*` with `X-Star-Archive-Protocol: 3`. Mixed `0.1.x`/`0.2.0` client-server deployments and automated `0.1.x` data migration scripts are not provided.
- **Non-destructive upgrade**: Upgrading to `0.2.0` does **not** delete, reset, or modify existing Hub volumes, `0.1.x` SQLite databases, or user deployments.
- **Environment variables**: The Hub server uses `STAR_HUB_INGEST_TOKEN` (required, distinct from read token), `STAR_HUB_READ_TOKEN` (required, distinct from ingest token), `STAR_HUB_DB_PATH` (default `/data/hub-v3.sqlite`), `PORT` (default `4310`), and `HOST` (default `0.0.0.0`). See the `@boringparts/star` `0.2.0` CHANGELOG for client environment variable migration.

### Breaking Changes

- **Replaced `/api/v1/*` and `GET /diagnostics` with `/api/v2/*` and `X-Star-Archive-Protocol: 3`**:
  - Removed all `/api/v1/*` endpoints (including `POST /api/v1/ingest/batch` and `GET /api/v1/export/jsonl`) and removed `GET /diagnostics` (keeping unauthenticated `GET /healthz` and read-authenticated `GET /api/v2/diagnostics`).
  - Every HTTP response (including errors and NDJSON/binary streams) sets `X-Star-Archive-Protocol: 3`; `POST /api/v2/ingest/batch` rejects mismatched `X-Star-Archive-Protocol` request headers with `400 PROTOCOL_INCOMPATIBLE`.
- **Append-only `ArchiveFact` batch ingestion (`POST /api/v2/ingest/batch`)**:
  - Replaced mutable entity-upsert batches with content-addressed `ArchiveFact` envelopes (`factId`, `factType`, `nodeId`, `observedAt`, `contentSha256`, `subject`, `payload`) plus deduplicated `blobs` and optional `telemetry`, verified for canonical SHA-256 integrity, node ownership, and monotonic object invariants.
  - Returns per-fact `SAVEPOINT` receipts `{ ackedBlobs, acked, unconfirmed, conflicts }` (`200` when conflict-free, `409` on `FACT_ID_CONTENT_CONFLICT`, `FACT_CHECKSUM_MISMATCH`, `NODE_OWNERSHIP_CONFLICT`, or `OBJECT_INVARIANT_CONFLICT`; missing blob/attachment dependencies report in `unconfirmed` with `MISSING_BLOB` / `MISSING_ATTACHMENT` without poisoning valid sibling facts).
- **Domain-separated v2 NDJSON export streams**:
  - Replaced `GET /api/v1/export/jsonl` with `GET /api/v2/export/execution` and `GET /api/v2/export/tickets` (`application/x-ndjson; charset=utf-8`), streaming `schemaVersion: 2` `ArchiveExportRecord` rows (`recordType`-tagged).
- **Slim `GET /api/v2/sessions/:sessionId` & `GET /api/v2/turns/:turnId` responses**:
  - Removed query slice parameters (`cursor`, `limit`) and embedded `turns`, `toolCalls`, `transcriptEntries`, `milestones`, `usageLedger`, `transcriptEntriesTotalCount`, and `nextTranscriptCursor` arrays from both endpoints.
  - `GET /api/v2/sessions/:sessionId` returns `session` (including `allowNestedDispatch` and optional `dispatchOrigin`), optional `nodeLastHeartbeatAt`, compact `latestTurn`, `turnsCount`, and aggregate record/gap counts (`toolCallsCount`, `transcriptEntriesCount`, `transcriptGapsCount`, `milestonesCount`, `usageLedgerCount`).
  - `GET /api/v2/turns/:turnId` replaces the full `session` object with static `sessionContext`, optional `nodeLastHeartbeatAt`, the single `turn` (including `replyDeliveryStatus`, `replyDeliveryDetail`, `observationGaps`, `daemonVersion`, `dispatchOrigin`), and per-turn counts.
- **Removed live Git dirty fields from persisted & returned `workspace` objects**: Removed `workspace.headCommit` and `workspace.dirty`; retained `workspace.baseCommit`, added optional historical `workspace.reclamation` (`reclaimedAt`, `commitHash`, `preservedGitRef`), and added shared worktree lease and retention fields (`creatorSessionId`, `activeUserSessionIds`, `worktreeRetainedFinal`, `worktreeRetainedReason`, `worktreeRetainedDetail`).

### Minor Changes

- **10 append-only `ArchiveFact` types**: Persists and projects `session_state`, `worktree_reclamation` (including terminal `explicit_keep` retention), `turn_observation`, `milestone`, `transcript_entry`, `tool_call_observation`, `attachment`, `usage_ledger`, `quota_snapshot`, and `ticket_graph_observation`.
- **Ticket-graph & write-origin read/export endpoints (`/api/v2`)** (authenticated with `STAR_HUB_READ_TOKEN`):
  - `GET /api/v2/ticket-graphs` and `GET /api/v2/ticket-graphs/:ticketGraphId/tickets` (out-of-order-safe per-replica ticket heads and `absentInLatestManifest`).
  - `GET /api/v2/ticket-history` (ordered **descending** by original `observedAt` then `factId`, with `originSessionId`/`originTurnId` matching confirmed written items `fileState: "written"` and optional `includeContent`) and `GET /api/v2/ticket-observations/:factId`.
  - `GET /api/v2/export/tickets` supporting `ticket_window` (`nodeId`, `ticketGraphId`, `from`, `to`) and `includeWriteTurns=true` (requiring `ticketGraphId`, forbidding `nodeId`/`from`/`to`, streaming full graph history plus deduplicated confirmed write-origin turns, transcripts, and usage/quota records).
- **Execution timeline, nested dispatch provenance, quotas, & execution export (`/api/v2`)**:
  - `GET /api/v2/execution-events` (ascending `observedAt` then `factId`, filterable by `recordKind`, `nodeId`, `sessionId`, `turnId`, `toolCallId` requiring `sessionId`, `from`, `to`).
  - `GET /api/v2/sessions/:sessionId/dispatched` and `GET /api/v2/turns/:turnId/dispatched` (reverse `dispatchOrigin` lookup with `childArchived`).
  - `GET /api/v2/quotas` (historical advisory quota snapshots in ascending `observedAt` order).
  - `GET /api/v2/export/execution` (`nodeId`, `sessionId`, `turnId`, `from`, `to`).
- **Paginated session & turn drill-down endpoints (`/api/v2`)** (default `limit: 50`, max `1000`, scope-bound keyset cursors):
  - `GET /api/v2/sessions/:sessionId/turns`
  - `GET /api/v2/sessions/:sessionId/milestones` and `GET /api/v2/turns/:turnId/milestones` (`tail` / `afterSeq`, including session-level milestones)
  - `GET /api/v2/sessions/:sessionId/ledger` and `GET /api/v2/turns/:turnId/ledger`
  - `GET /api/v2/sessions/:sessionId/tools`, `GET /api/v2/turns/:turnId/tools`, `GET /api/v2/sessions/:sessionId/tool?toolCallId=...`, and `GET /api/v2/turns/:turnId/tool?toolCallId=...` (`409 TOOL_CALL_TURN_MISMATCH` on cross-turn lookup)
  - `GET /api/v2/sessions/:sessionId/transcript`, `GET /api/v2/turns/:turnId/transcript`, `GET /api/v2/transcript-entries/:entryId`, and `GET /api/v2/attachments/:attachmentId` (`x-content-sha256` header, `422 EXTERNAL_REFERENCE_ONLY` for external references).

## 0.1.1

### Patch Changes

- The Hub image now checks `/healthz` on the configured port. Standalone Docker containers and Compose deployments share the same health check.

## 0.1.0

### Minor Changes

- Introduce the self-hosted Hub Server container image (`ghcr.io/boringparts/star-hub:0.1.0` and `:latest` for `linux/amd64` and `linux/arm64`) with standalone `compose.yaml` deployment, separate `STAR_HUB_INGEST_TOKEN` and `STAR_HUB_READ_TOKEN` bearer tokens, and persistent session archival, query, and offline export APIs.
- Initial `0.1.0` public release delivering synchronized Node CLI & SDK (`@boringparts/star`), Archive Query CLI (`@boringparts/star-hub`), and dual-architecture Hub Server container image (`ghcr.io/boringparts/star-hub` for `linux/amd64` and `linux/arm64`) under the MIT license, requiring Node.js `>=24.0.0` (officially verified on Linux x64) for the CLI packages and maintaining backwards compatibility within the `0.1.x` minor series.
