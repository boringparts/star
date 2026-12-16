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
  - `star-hub transcript <id> [--limit N] [--cursor <c>]`, `star-hub entry <entryId> [--session <sid>]`, and `star-hub attachment <attachmentId> --out <file> [--session <sid>]` (inline bytes only; `external_reference` fails 422 `UNPROCESSABLE_ENTITY`)
- Pass each returned `nextCursor` (`NextCursor:` in text mode) verbatim to `--cursor`. Preserve missing usage/cost fields as unknown and treat quotas as advisory only.

## Freshness, Git boundaries, and Hub export

- Distinguish Hub timestamps carefully: `lastHeartbeatAt` (node heartbeat), `catalogObservedAt` and `diagnosticsObservedAt` (latest acknowledged catalog/diagnostics snapshots), item/query `observedAt`, and session `updatedAt`. `diagnostics.observedAt` dates the Hub query itself.
- Hub queries reflect acknowledged archives only: missing sessions may be `local_only` or pending upload, and stale `running`/`unknown` turns may already have finished on the node. Verify live turn state, pending uploads, and live Git working-tree edits/commits directly with native `git` and `star` on the originating node (`baseCommit` and `reclamation` evidence are historical markers, not live Git state).
- Export offline bundles with `star-hub export (--session <id> | --node <id>) --out <dir> [--from <iso> --to <iso>] [--strict]`:
  - Never overwrites existing `transcript.jsonl` or `attachments` (`EXPORT_DESTINATION_EXISTS`), even on 0-record exports; unrelated sibling files stay intact. Only inline attachments are materialized.
  - `--from` and `--to` require explicit timezone offsets, are inclusive on `observedAt`, and should be reported alongside `recordsCount` (`0` matches still succeed). `--strict` checks completeness of matching archived records (`transcriptGapsCount`, `completeness`, `omittedBytes`).
