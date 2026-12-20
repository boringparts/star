---
name: star-hub
description: Query archived node snapshots, sessions, transcripts, usage, or export offline bundles from a Star Hub with `star-hub`.
---

# Star Hub

Standalone read-only Hub client requiring no local `star` daemon, node config, or coding harnesses. Under `STAR_MANAGED=1`, every command—including `--help` and `--schema`—rejects before option parsing with structured `managedForbidden` JSON (`exit 1`) on stderr; report back to the outer caller.

## Authentication, output, and `--schema` discovery

- Configure via `STAR_HUB_READ_URL` and `STAR_HUB_READ_TOKEN` (override per command with `--hub-url` and `--token`; explicit overrides never fall back on failure). Node ingest tokens (`STAR_HUB_INGEST_TOKEN`) are rejected with 403 `FORBIDDEN`.
- Output defaults to `--output structured` JSON (only `structured` and `text` modes exist). Pass `--output text` for concise human output with `Next:` error hints. Invalid options/flags always write structured `usageFailure` JSON (`schemaVersion: "3"`) to stderr and exit `2` even with `--output text`; runtime errors follow `--output` (`exit 1`).
- Discover exact contracts with `--schema`:
  - `star-hub --schema`: root command directory
  - `star-hub <cmd> --schema`: command summary and next selectors
  - `--schema=input`, `--schema=success:structured`, `--schema=failures:structured`, `--schema=wire:structured`
  - For streaming `star-hub logs`, `--schema=success:structured` returns stream delivery only; inspect milestone records with `--schema=records:structured` and full line-delimited JSON frames with `--schema=wire:structured`.

## Inspect archived nodes, sessions, and details

- Discover nodes (`nodes [--node <id>] [--limit N] [--cursor <c>]`), inspect one node (`node <nodeId>`), browse models (`models [--node <id>] [--harness <h>] [--model <m>] [--cursor <c>]`), inspect Hub/node diagnostics (`diagnostics`), and list sessions (`sessions [--node <id>] [--harness <h>] [--status <s>] [--limit N] [--cursor <c>]`).
- `session <sessionId>` and `turn <turnId>` return **slim overview records and counts** without bundled turn/tool/ledger/transcript arrays. Drill down explicitly with:
  - `star-hub turns <sessionId> [--limit N] [--cursor <c>]` — paginated turn summaries
  - `star-hub logs <id> [--tail N] [--after-seq N]` — archived milestone replay in ascending sequence order (no `--follow`)
  - `star-hub ledger <id> [--limit N] [--cursor <c>]` — sparse usage ledger and linked quota snapshots
  - `star-hub tools <id> [--limit N] [--cursor <c>]` and `star-hub tool <id> <toolCallId>` — tool call index and evidence-backed detail
  - `star-hub transcript <id> [--limit N] [--cursor <c>]`, `star-hub entry <entryId>`, and `star-hub attachment <attachmentId> --out <file>` (inline bytes only; `external_reference` fails 422 `UNPROCESSABLE_ENTITY`)
  - `star-hub session-history <sessionId> [--limit N] [--cursor <c>]`, `star-hub turn-history <turnId> [--limit N] [--cursor <c>]`, and `star-hub tool-history <sessionId> <toolCallId> [--limit N] [--cursor <c>]` — archived state-change observation histories distinct from projected current state
  - `star-hub execution-events [--node <id>] [--session <id>] [--turn <id>] [--from <iso> --to <iso>] [--limit N] [--cursor <c>]` — paginated execution fact observations filtered by original `observedAt`
  - `star-hub dispatched <id> [--limit N] [--cursor <c>]` — reverse lookup of nested dispatches originating from a session or turn via `dispatchOrigin`
  - `star-hub quotas [--node <id>] [--harness <h>] [--from <iso> --to <iso>] [--limit N] [--cursor <c>]` — archived quota snapshot history
  - `star-hub ticket-changes <turnId|sessionId> [--include-content] [--limit N] [--cursor <c>]` — reverse lookup of confirmed written ticket changes (`fileState: "written"`) linked via `ticketChangeOrigin` (distinct from `dispatchOrigin`, which records nested dispatch)
  - `star-hub tickets graphs|list|history|observations|observation|export|export-graph` — read-only ticket graph queries and offline exports (preserving leading zeros verbatim and showing `ticketChangeOrigin` when both the originating turn/session and ticket write reported to this Hub at write time). Ticket text pasted into prompts or returned by harness tool output is archived verbatim inside that session's transcript under the session's archive destination; Star never rewrites transcript text or infers `ticketChangeOrigin` from it.
- Pass each returned `nextCursor` (`NextCursor:` in text mode) verbatim to `--cursor`. Preserve missing usage/cost fields as unknown and treat quotas as advisory only.

## Freshness, Git boundaries, and Hub export

- Distinguish Hub timestamps carefully: `lastHeartbeatAt` (node heartbeat), `catalogObservedAt` and `diagnosticsObservedAt` (latest acknowledged catalog/diagnostics snapshots), item/query `observedAt`, and session `updatedAt`. `diagnostics.observedAt` dates the Hub query itself.
- Hub queries reflect acknowledged archives only: missing sessions may be `local_only` or pending upload, and stale `running`/`unknown` turns may already have finished on the node. Verify live turn state, pending uploads, and live Git working-tree edits/commits directly with native `git` and `star` on the originating node (`baseCommit` and `reclamation` evidence are historical markers, not live Git state).
- Export offline v2 bundles with `star-hub export --out <dir> [--node <id>] [--session <id>] [--turn <id>] [--from <iso> --to <iso>] [--strict]`, `star-hub tickets export --out <dir> [--node <id>] [--graph <id>] [--from <iso> --to <iso>] [--strict]`, and `star-hub tickets export-graph <ticketGraphId> --out <dir> [--strict]`:
  - Streams multi-record-type `archive.jsonl` (v2 NDJSON) and materializes inline attachments only; never overwrites reserved names `archive.jsonl`, `transcript.jsonl`, or `attachments` (`EXPORT_DESTINATION_EXISTS`), even on 0-record exports, while keeping unrelated sibling files intact.
  - `--from` and `--to` require explicit timezone offsets, are inclusive on original `observedAt`, and should be reported alongside `recordsCount` (`0` matches still succeed). `--strict` checks completeness of matching archived records (`transcriptGapsCount`, `completeness`, `omittedBytes`).

## Upgrading from Star 0.2.0

New Hub deployments default to `/data/hub-v2.sqlite` and reject Star 0.2.0 Hub SQLite databases (`LEGACY_HUB_STORAGE_UNSUPPORTED`) without modifying existing data, WAL files, or inline attachments. Follow this order:

1. Finish active turns, handle worktrees, and flush pending archive uploads with Star 0.2.0, then stop the old daemon and Hub.
2. Deploy the new Hub with a fresh `STAR_HUB_DB_PATH` (default `/data/hub-v2.sqlite`).
3. Start the new node with a fresh `STAR_STATE_DIR` (default `<xdgData>/star-v2`) and configure Hub reporting.
4. Switch archive readers to the new `star-hub` client.
