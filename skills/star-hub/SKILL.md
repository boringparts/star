---
name: star-hub
description: Query archived sessions, ticket graphs, provenance, or export offline `archive.jsonl` bundles from a Star Hub with `star-hub`.
---

# Star Hub

## Managed-session gate and CLI discovery

- **Under `STAR_MANAGED=1`**, every `star-hub` invocation—including `--help` and `--schema`—exits `1` (`MANAGED_RECURSION_FORBIDDEN`) before option parsing; delegate Hub reads to an unmanaged outer caller.
- **Standalone discovery**: `star-hub` runs without a local daemon, node config, or harnesses and never alters node reporting. Authenticate via `STAR_HUB_READ_URL` and read-only `STAR_HUB_READ_TOKEN` (node ingest tokens fail `403`), and run `star-hub --help`, `star-hub <cmd> --help`, `star-hub tickets --help`, and `--schema` to inspect commands, filters, cursors, and wire schemas.

## Archive model and interpretation

- **Acknowledged ceiling vs live node**: Hub reflects acknowledged uploads only—absent records may be `local_only` or still queued on the node, and `running` / `unknown` turns may already have settled locally. Check live turn progress, pending uploads, and live Git working-tree state on the originating node (`baseCommit` and `reclamation` are historical boundary markers).
- **Slim projections vs observation timelines**: overview commands (`session`, `turn`, `tool`, `tickets list`) return current projections and counts without embedded arrays; drill into `execution-events` (filtering by `--kind`, `--node`, `--session`, `--turn`, `--tool-call` with required `--session`, and time window—includes terminal explicit-keep `worktree_reclamation` facts with `outcome: "retained"`, `final: true`, `retentionReason: "explicit_keep"`), `tickets history`, `tickets observation <factId>`, `logs`, `transcript` / `entry`, `tools`, or `ledger` for append-only facts and payloads.
- **Two distinct provenance graphs**: use `dispatched` to trace nested session/turn creation (`dispatchOrigin`) and `tickets history --turn <turnId>` / `--session <sessionId>` to trace confirmed written ticket mutations (`ticketChangeOrigin`, `fileState: "written"`). Use `tickets observation <factId> [--include-content]` to recover full batch context. Both require dual-end same-Hub reporting when the action occurs; ticket text inside prompts or tool transcripts archives verbatim with that session without creating `ticketChangeOrigin` links.
- **Clock scopes and observational metrics**: separate `diagnostics.observedAt` (Hub query time), `lastHeartbeatAt` (node contact), `catalogObservedAt` / `diagnosticsObservedAt` (node snapshots), fact `observedAt` (matched by inclusive `--from` / `--to` filters even after delayed upload), and `session.updatedAt`. Treat sparse usage ledgers and quota snapshots as observational only—leave omitted fields unknown.

## Choosing an offline export scope

Pick the export command matching your boundary (inspect `<cmd> --help` for filters, reserved destination names, and `--strict` checks):

- `star-hub export`: execution window only (excludes ticket-graph records).
- `star-hub tickets export`: ticket-graph window only by default (`--graph`, `--node`, `--from`, `--to`; excludes execution records and attachments). Pass `--graph <ticketGraphId> --include-write-turns` (without `--node`, `--from`, or `--to`) to export full graph history plus deduplicated confirmed write-origin turns, transcripts, inline attachments, and one `usage_ledger` per turn (excludes same-session read-only turns, `sync` turns, `dispatchOrigin` relatives, and prompt mentions).

Passing `--strict` validates completeness of the exported archived records only; it never proves nodes have zero `local_only` or unacknowledged work.
