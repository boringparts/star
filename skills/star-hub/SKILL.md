---
name: star-hub
description: Query and interpret archived Star Hub records, diagnostics, and offline exports. Use when auditing node snapshots, quotas, sessions, turns, transcripts, or sparse usage ledgers; running or verifying JSONL bundle exports; judging missing, stale, or empty archive evidence; or returning Hub lookup needs from a STAR_MANAGED sub-agent.
---

# Star Hub Archive Investigation

`star-hub` is a standalone read-only client for outer callers querying archived snapshots on a Star Hub (no local `star` daemon or harnesses required; authenticates with a read-only token, never an ingest token).

## Scope and Contract Discovery

- **Outer-caller boundary**: When running inside a `STAR_MANAGED` sub-agent, every `star-hub` invocation (including `--help` and `--schema`) is rejected before any network or disk access. Stop retrying and return the Hub lookup or export request to the outer caller.
- **Discover exact syntax at runtime**: Run `star-hub --help`, `star-hub <command> --help`, and `star-hub <command> --schema` from the installed binary instead of guessing flags, payload shapes, or error codes. Keep the two pagination models distinct: list endpoints (`nodes`, `models`, `sessions`) page via opaque `nextCursor` strings, whereas detail endpoints (`session`, `turn`) slice only `transcriptEntries` via non-negative integer `nextTranscriptCursor` sequence numbers.

## Snapshot Freshness and Missing Records

- **Last-acknowledged vs live state**: `nodes`, `node`, `models`, `sessions`, `session`, `turn`, and `diagnostics.nodes[]` reflect each node's **last acknowledged report**, not live daemon execution. Only `diagnostics.storage` and `diagnostics.observedAt` reflect the Hub's current database state at query time. Check `lastHeartbeatAt`, `catalogObservedAt`, `diagnosticsObservedAt`, and `updatedAt` before treating any node or session state as current.
- **Absence never proves non-execution**: Missing sessions, missing turns, or stale `running`/`unknown` statuses on a Hub never prove a task never ran or remains active. A session can be absent or behind when created as `local_only`, archived to a different Hub (`archiveHubUrl`), held locally as pending archive uploads not yet acknowledged by this Hub, or left unverified after a node crash. When a node is offline or upload authentication is blocked, the Hub receives no updates and shows only stale `lastHeartbeatAt` and `diagnosticsObservedAt` — inspect the origin node directly rather than expecting an offline or auth-blocked node to report live pending upload backlogs to the Hub.
- **Trace origin and escalate to the origin node**: Read `nodeId`, `archiveMode`, and `archiveHubUrl` on archived records (and query `nodes` or `node <nodeId>`) to trace the origin node and archive destination. Whenever a decision requires live process status, pending archive uploads not yet acknowledged by this Hub, `local_only` sessions, or unrecovered worktree changes, ask that origin node's outer caller to inspect locally with `star`.

## Progressive Drill-Down and Evidence Honesty

- **Drill down before pulling full payloads**: Narrow candidates with `nodes` and lightweight `sessions` summaries (using `nodeId`, `archiveMode`, and `archiveHubUrl` to confirm origin node and archive routing) first, inspect `session` or `turn` for turns, `toolCalls`, `milestones`, `usageLedger`, and transcript index metadata, and fetch full bodies (`entry`) or inline files (`attachment`) only for the entries you need.
- **Keep gaps and sparse ledgers explicit**: Check `transcriptGapsCount`, `hasTranscriptGap`, `completeness`, and `omittedBytes` before treating a transcript as whole. Treat `usageLedger` tokens and costs as sparse observations and `quotaSnapshots` as advisory snapshots; leave unreported fields unset rather than estimating usage or assuming dispatch permission.

## Export Boundaries and Completeness

- **Protect `--out` and verify entry-window semantics**: Before running `star-hub export --out <dir>`, confirm nothing in `--out` depends on preserving an existing `transcript.jsonl` or `attachments/`, and match `--from`/`--to` against each transcript entry's `observedAt` rather than session `createdAt` or turn `startedAt` (see `star-hub export --help` for replacement, symlink, and `external_reference` rules).
- **Interpret `recordsCount` and `--strict` accurately**: An export with `recordsCount: 0` succeeds cleanly when no archived entry matches the filters; it does not mean the export failed or that no sessions exist. Passing `--strict` verifies only that the **records actually exported from this Hub** (and their associated turns, tool calls, and sessions) contain no known gaps, truncation, interruptions, or `lost`/`unknown` states; it cannot rule out `local_only` sessions, pending archive uploads not yet acknowledged by this Hub, or entries outside your filters. Separate Hub-confirmed facts from unverified blind spots in every conclusion.
