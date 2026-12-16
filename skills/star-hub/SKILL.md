---
name: star-hub
description: Inspect archived Star sessions and node snapshots or export transcripts with `star-hub`.
---

# Star Hub

In a Star-managed session (`STAR_MANAGED`), pass the lookup or export request to the parent agent. Even `star-hub --help` is blocked.

Use `STAR_HUB_URL` and `STAR_HUB_READ_TOKEN`. The standalone client needs no local daemon and rejects ingest tokens. Check `star-hub <command> --help` for flags and `--schema` for response fields.

## Trace an archived session

- Use `nodes` and `sessions` to locate a session. Confirm `nodeId` and `archiveHubUrl`, then inspect `session` or `turn`. Fetch full entries with `entry` and inline files with `attachment` as needed.
- Pass the returned cursor unchanged to `--cursor`. Lists use an opaque `nextCursor`. For `session` and `turn`, `nextTranscriptCursor` is a decimal string that pages only `transcriptEntries`.
- Check `transcriptGapsCount`, `hasTranscriptGap`, `completeness`, and `omittedBytes` before claiming a transcript is complete. Leave missing usage and cost figures unknown. Treat quotas as advisory.

## Judge freshness

Check the last acknowledged timestamps (`lastHeartbeatAt`, `catalogObservedAt`, `diagnosticsObservedAt`, session `updatedAt`). The top-level `diagnostics.observedAt` dates the Hub check only.

A missing session may be local-only, pending upload, or archived elsewhere. A stale `running` or `unknown` turn may have ended. Verify live execution, pending uploads, and worktree changes on the originating node with `star`.

## Export

Use a new directory (or one without `transcript.jsonl` or `attachments`) for `star-hub export --out <dir>`. Existing `transcript.jsonl` or `attachments` entries are never overwritten (`EXPORT_DESTINATION_EXISTS`), even for zero-record exports; unrelated files stay intact. Only inline attachments are downloaded.

`--from` and `--to` include both endpoints and filter each entry by `observedAt`. Report the filters and `recordsCount`. A zero count is valid. `--strict` checks only matching archived records and their associated data.
