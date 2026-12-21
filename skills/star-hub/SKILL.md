---
name: star-hub
description: Query archived sessions, ticket graphs, provenance, or export offline `archive.jsonl` bundles from a Star Hub with `star-hub`.
---

# Star Hub

## Managed-session gate and standalone discovery

- **Under `STAR_MANAGED=1`**, every `star-hub` invocation—including `--help` and `--schema`—exits `1` (`MANAGED_RECURSION_FORBIDDEN`) before option parsing; delegate Hub queries to an unmanaged outer caller.
- **Standalone read-only access**: run `star-hub` without a daemon, node config, or harnesses; it never alters node reporting. Authenticate via `STAR_HUB_READ_URL` and read-only `STAR_HUB_READ_TOKEN` (node ingest tokens return `403`). `logs` replays static archived milestones (not live tailing). Inspect current flags, cursors, and schemas via `--help` and `--schema`; structured runtime failures carry `recommendedAction`, rendered verbatim as `Next:` in `--output text`.

## Archive model and query ordering

- **Acknowledged ceiling vs live node**: Hub reflects acknowledged uploads only—`local_only` or queued records are absent, and `running` / `unknown` turns may already have settled locally. Check live turn progress, pending uploads, and live Git state on the originating node (`baseCommit` and `reclamation` mark historical boundaries only).
- **Slim projections vs append-only facts**: overview commands (`session`, `turn`, `tool`, `tickets list`) return current projections and counts without embedded arrays. Drill into `execution-events` (text output prints per-`factType` semantic summaries and includes terminal `explicit_keep` `worktree_reclamation` facts with `outcome: "retained"`, `final: true`, `retentionReason: "explicit_keep"`), `tickets history`, `tickets observation <factId>`, `logs`, `transcript` / `entry`, `tools`, or `ledger`. Ticket observations expose a single `factId` (no `observationId`).
- **Descending ticket history and timestamps**: `star-hub tickets history --graph <ticketGraphId>` orders observations **descending** by original `observedAt` then `factId` (newest first, cursor-paginated), matching local `star tickets history --graph <ticketGraphId>`. Pass ISO-8601 timestamps with an explicit timezone offset (`Z` or `±HH:MM`) to `--from` / `--to`.
- **Two distinct provenance graphs**: `dispatched` traces nested session/turn creation (`dispatchOrigin`), while `tickets history --turn <turnId>` / `--session <sessionId>` traces confirmed written ticket mutations (`ticketChangeOrigin`, `fileState: "written"`—recorded automatically for both ordinary and `--allow-nested-dispatch` managed sessions reporting to the same Hub). Run `tickets observation <factId> [--include-content]` to recover the full batch. Ticket text in prompts or tool transcripts archives verbatim without creating `ticketChangeOrigin` links.
- **Clock scopes and observational metrics**: separate `diagnostics.observedAt` (query time), `lastHeartbeatAt` (node contact), `catalogObservedAt` / `diagnosticsObservedAt` (node snapshots), fact `observedAt` (matched by inclusive `--from` / `--to` filters even after delayed upload), and `session.updatedAt`. Treat sparse usage ledgers and quota snapshots as observational only; omitted fields stay unknown.

## Offline export scopes and local contract checks

- `star-hub export`: execution window only (excludes ticket-graph records).
- `star-hub tickets export`: ticket-graph window only by default (`--graph`, `--node`, `--from`, `--to`; excludes execution records and attachments).
- `star-hub tickets export --graph <ticketGraphId> --include-write-turns`: exports full graph history plus deduplicated confirmed write-origin turns, transcripts, inline attachments, and one `usage_ledger` per turn (excludes same-session read-only turns, `sync` turns, `dispatchOrigin` relatives, and prompt mentions). Local CLI contract rules require `--graph` and forbid `--node`, `--from`, and `--to` when `--include-write-turns` is set; invalid combinations fail locally at exit `2` (`usageFailure`) before making any network request or creating `--out`.

Passing `--strict` validates completeness of exported archived records only; it never proves nodes have zero `local_only` or unacknowledged work.
