---
name: star
description: Dispatch, monitor, inspect, or export local coding agent sessions on a node with `star`.
---

# Star

In a managed session (`STAR_MANAGED=1`), `star tickets` commands (and `@boringparts/star/tickets`) are allowed by default for local ticket graph reads and writes. Session control commands are only available when the session was created with `--allow-nested-dispatch` and carries verifiable session credentials. `setup`, `daemon`, and `star-hub` are always rejected; unauthorized commands and top-level discovery flags (`--help`, `--schema`, `--version`) fail before option parsing with structured `managedForbidden` JSON (`exit 1`) on stderr.

## Output, errors, and `--schema` discovery

- Output defaults to `--output structured` JSON (only `structured` and `text` modes exist). Pass `--output text` for concise human-readable diagnostics with actionable `Next:` error hints.
- Error channels: business/runtime errors follow the selected `--output` mode (`exit 1`); invalid arguments/flags always write structured `usageFailure` JSON (`schemaVersion: "3"`) to stderr and exit `2` even with `--output text`; rejected `STAR_MANAGED=1` invocations always write structured `managedForbidden` JSON (`exit 1`).
- Discover contracts dynamically instead of guessing:
  - `star --schema` (or `star daemon --schema`): command directory
  - `star <cmd> --schema`: command summary and next selectors
  - `--schema=input`, `--schema=success:structured`, `--schema=failures:structured`, `--schema=wire:structured`
  - For streaming `star logs`, `--schema=success:structured` reports stream delivery only; use `--schema=records:structured` for milestone/control items and `--schema=wire:structured` for full line-delimited JSON stream frames.

## Setup, diagnostics, and quota

- Passive checks that never start a stopped daemon: `star daemon status`, `star doctor --no-refresh`, `star daemon stop`, and `star setup` (hot-applies only if the daemon is running).
- Run `star doctor` (`--refresh` default) to actively probe harnesses; check `overallStatus` (`ready`, `degraded`, `unhealthy`, `unknown`), `daemonRunning`, and `snapshotStatus`.
- Configure single-hub node ingestion with `star setup --hub-url <url> --token-stdin` (or `--no-hub` to immediately pause reporting and heartbeats while retaining pending archive uploads and reporting the retained Hub URL, pending upload count, open archived session IDs, and retained archived worktree session IDs, or `--apply` to hot-reload manual config edits), or start the daemon with paired `STAR_HUB_INGEST_URL` + `STAR_HUB_INGEST_TOKEN`. Switching to a different Hub URL fails with `HUB_SWITCH_BLOCKED` while pending archive uploads, open archived sessions, or unreclaimed archived worktrees remain for the original Hub—even while paused (`local_only` work never blocks switching, and same-Hub token updates take effect immediately without draining). Read queries (`star-hub`) use independent `STAR_HUB_READ_URL` + `STAR_HUB_READ_TOKEN` variables and never affect or conflict with node reporting. When a caller's `STAR_HUB_INGEST_*` environment conflicts with the active node setting, new sessions and ticket writes proceed as `local_only` with an explicit `archiveNotice` (`queued: false`, never backfilled).
- Ticket graphs (`star tickets`): manage local Markdown ticket graphs with `check`, `init`, `create`, `batch`, `show`, `list`, `status`, `deps`, `history`, `fork-id`, and `sync` without requiring node setup, a daemon, harnesses, or a Hub. Ticket IDs preserve leading zeros verbatim (`01` and `1` are distinct). Read-only queries (`check`, `list`, `show`, `history`) never add history records; `history --turn <turnId>` requires nested dispatch authorization in managed sessions.
- Ticket reporting and transcript boundary: whether a ticket graph change uploads depends on the node setting at write time. Structured `ticketChangeOrigin` links upload only when both the originating turn/session and the ticket write report to the same Hub at write time (never backfilled later). Ticket text pasted into prompts or returned by harness tool output is archived verbatim inside that session's transcript under the session's archive destination; Star never rewrites transcript text or infers structured ticket write-origin links from it.
- Inspect native quota snapshots with `star quota [--refresh] [--harness <name>]`; treat quotas as advisory only (historical 429s do not block dispatch).

## Dispatch, wait, and follow-up

- Discover enabled targets with `star models [--harness <name>]`. Use `star invoke` for create+run or `star create` then `star send` (`--effort <level>` applies to `create`/`invoke` only, not `send`; `invoke`/`send` support `-p <text>` or `--prompt-stdin` for multi-line/large prompts, `--detach`, and `--request-id <id>`).
- `--workspace worktree` checks out committed `HEAD` (which must contain any relative `--cwd`). Copy uncommitted local edits into `workspace.worktreePath` before `send`, or use `--workspace inherit`.
- Pass a unique `--request-id` on `create`/`invoke`/`send` so ambiguous transport failures can replay safely with identical inputs; otherwise inspect `star list --all` first.
- Wait with `star wait <ids...> [--timeout-ms <ms>] [--all|--any]`:
  - Exit `0` means the wait condition settled—**inspect `turns[].status`, `replyDeliveryStatus`, `observationGaps`, `error`, and `targetDivergence`** because `failed`, `interrupted`, `lost`, missing replies, and observation gaps still satisfy exit `0`. With `--any`, unselected turns may keep running.
  - Exit `1` means `timedOut` or `blockedByUnknown` (check `pendingTurnIds` and `unknownTurnIds`).
- Wait for terminal settlement after `star interrupt` before editing shared files (`stopping`/`unknown` workers may still write). For `unknown` turns, `star status <turnId>` re-verifies process exit; `star close <id> --force` or `star kill <id>` stops confirmed single-session workers and settles the turn as `lost`.
- Before follow-up `star send <sessionId>`, inspect `star status <sessionId>`: confirm `lifecycle=open`, no active turn, and follow-up readiness (`turnCount === 0` is unstarted and ready for its first turn; `turnCount > 0 && !nativeContextRecoverable` cannot resume—start a new session). Compare requested target/selection (`effortSelection`) against `observedTarget` (`unobserved` means not observed by the harness, never catalog `defaultEffort`) and `targetDivergence`.

## Inspect history, live Git, export, and cleanup

- Query local history with `star list` (filters + `--limit`/`--cursor`), `star turns <sessionId>`, `star logs <id> [--tail N|--after-seq N] [--follow]`, `star tools <id>`, `star tool <id> <toolCallId>`, `star ledger <id>`, `star transcript <id>`, `star entry <entryId>`, and `star attachment <attachmentId> --out <file>`. Pass `nextCursor` verbatim (`NextCursor:` in text mode).
- Inspect live workspace edits, status, and commits directly with native `git` inside `workspace.effectiveCwd` / `worktreePath` on this node; `baseCommit` and closed-worktree `reclamation` fields (`commitHash`, `preservedGitRef`) are historical boundary markers, not live Git state.
- Export offline transcripts with `star export --session <id> --out <dir> [--strict]`. Existing `transcript.jsonl` or `attachments` entries refuse without overwriting (`EXPORT_DESTINATION_EXISTS`); unrelated files remain intact. **`--strict` verifies local records only** and does **NOT** prove Hub archive sync—check `archiveSync` (`state: "confirmed"`, `pendingCount: 0`; note `lastNodeContactAt` is node-level contact, not per-turn proof).
- Use `--keep-worktree` with `close`/`kill` to keep clean worktrees; `gc` reclaims only idle workers and verified clean closed/orphan worktrees.

## Upgrading from Star 0.2.0

This release isolates node state (default `<xdgData>/star-v2`) and local IPC (`protocolVersion: 4`) from Star 0.2.0; pointing at a 0.2.0 state directory or worktrees marker fails without modifying, reclaiming, or sending legacy data (`LEGACY_STATE_DIR_UNSUPPORTED`, or `PROTOCOL_INCOMPATIBLE` if a 0.2.0 daemon is still running). Follow this order:

1. Finish active turns, handle worktrees, and flush pending archive uploads with Star 0.2.0, then stop the old daemon and Hub.
2. Deploy the new Hub with a fresh `STAR_HUB_DB_PATH` (default `/data/hub-v2.sqlite`).
3. Start the new node with a fresh `STAR_STATE_DIR` (default `<xdgData>/star-v2`) and configure Hub reporting.
4. Switch archive readers to the new `star-hub` client.
