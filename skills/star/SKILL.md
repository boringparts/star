---
name: star
description: Drive local coding-agent sessions, manage Markdown ticket graphs, or configure node Hub reporting with `star`.
---

# Star

## Local Markdown ticket graphs

- **Author tickets as Markdown**: place ticket files in `ticketsDir` (default `issues/`) with minimal 4-line YAML frontmatter (`id`, `status`, optional `blocked_by`, leading zeros preserved so `01` and `1` stay distinct):
  ```markdown
  ---
  id: "01"
  status: "open"
  blocked_by: []
  ---
  ```
  Moving, renaming, or editing titles preserves identity while `id` stays unchanged; changing `id` starts a separate identity, and reusing an earlier `id` continues that ID's history. Plain Markdown files without YAML frontmatter are skipped and counted as `skippedMarkdownCount` in `star tickets check`; frontmatter containing `status` or `blocked_by` without a string `id` is rejected read-only without modifying the file.
- **Initialize and validate the graph**: run `star tickets init --completed-status <status>` (required repeatable flag; fails if a graph config already exists, rejects existing frontmatter files missing a string `id` without modifying them, and records the graph definition only with `partial` / Hub `partial_write` completeness—run `star tickets sync` to archive existing tickets as a complete snapshot). `ticketsDir` must exist as a directory for `check`, `list`, `sync`, `status`, and `deps` (missing or non-directory paths fail explicitly). Copy `issues/` alone before `init` for an independent `ticketGraphId`; copy `star-tickets.json` across worktrees to share one `ticketGraphId` with separate replica histories.
- **Seven local operations and unified SDK**: the CLI and `@boringparts/star/tickets` SDK (`createStarTicketsClient({ cwd, stateDir, socketPath, env })`) expose `init` (`initGraph`), `check` (`checkGraph`), `list` (`listTickets`), `status` (`updateTicketStatus`), `deps` (`updateTicketDeps`), `history` (`listHistory`), and `sync` (`syncGraph`). Pass `socketPath` when targeting a daemon on a custom Unix socket so writes query and wake that node. Responses use unified fields `statusBefore`/`statusAfter`, `blockedByBefore`/`blockedByAfter`, single `factId`, and `completeness`. Local `star tickets history --graph <ticketGraphId>` and `listHistory({ ticketGraphId })` return observations **descending** by `observedAt` (newest first, cursor-paginated). Unfinished prerequisites never block `status` updates; run `sync` after manual edits to record observation time (not initial authorship).

## Managed-session gate, exclusive workers, and provenance

- **Per-session exclusive workers**: every session (`codex`, `agy`, `mcode`, `opencode`) runs in its own exclusive harness process; follow-up `send` turns reuse that session's process, and force-closing terminates only that session's worker. **Ordinary managed sessions** (without `--allow-nested-dispatch`) automatically record `ticketChangeOrigin` on `star tickets status` and `deps` writes.
- **`--allow-nested-dispatch` scope**: enable `--allow-nested-dispatch` at session creation strictly to authorize nested session control commands and `star tickets history --turn` (defaults off). Under `STAR_MANAGED=1`, `star tickets` (including `--help` and `--schema`, except `tickets history --turn`) works by default without a daemon or nested-dispatch permission; `setup`, `daemon`, `star-hub`, and unauthorized top-level `star --help` / `--schema` exit `1` (`MANAGED_RECURSION_FORBIDDEN`) before option parsing—delegate those to the outer caller.
- **Live contracts and failure hints**: inspect current flags and wire schemas via `--help` and `--schema` (`star`, `star <cmd>`, `star tickets`). Structured runtime failures include `recommendedAction`, rendered verbatim as `Next:` in `--output text`.

## Session dispatch, worktree retention, and Hub switching

- **Worktree checkout vs `inherit`**: `--workspace worktree` checks out committed `HEAD` only (copy uncommitted edits into `workspace.worktreePath` before `send`, or choose `--workspace inherit`). Child sessions sharing a managed worktree via `inherit --cwd <worktreePath>` defer reclamation until the last active session closes.
- **Single retention decision point**: explicit worktree retention belongs solely to `star close <sessionId> --keep-worktree` (not `create` or `invoke`). While sibling shared sessions remain open, closing either the creator or a shared session persists `keepWorktree: true` with transitional `shared_in_use`; once the last active shared session closes, it transitions to terminal `explicit_keep` (`final: true`) and confirms on the original Hub, unblocking Hub switching without deleting the directory. Duplicate closes or later `--workspace inherit` reuse decouple from the old worktree's archive.
- **Detached dispatch and settlement**: dispatch non-trivial turns with `--detach` and a unique `--request-id` (replayable with `--detach` to recover an ambiguous receipt), then wait via `star wait`. Exit `0` from `wait` means _settled_, not _succeeded_—inspect `status`, `replyDeliveryStatus`, `observationGaps`, `error`, and `targetDivergence` together. Wait for terminal settlement after `star interrupt` before editing shared files. Check `star status <sessionId>` (text mode shows `WorktreeRetainedReason:`, `WorktreeRetainedDetail:`, and `LatestReply:`) before `star send`; when `turnCount > 0 && !nativeContextRecoverable`, harvest changes with `git` and open a fresh session.
- **Hub setup and switching**: supply ingest tokens only via piped stdin (`printf '%s\n' "$TOKEN" | star setup --hub-url <url> --token-stdin`). Existing `local_only` sessions and prior local ticket observations stay local with zero backfill after configuring a Hub. Before switching Hubs, close open archived sessions, clear dirty or temporarily retained worktrees (via `star gc` or the retention step above), and drain pending outbox items.

## State, diagnostics, and reporting boundaries

- **Live Git vs historical markers**: inspect live files, status, and commits with `git`; `baseCommit` and `reclamation` (`commitHash`, `preservedGitRef`) mark lifecycle boundaries only.
- **Reporting destination and provenance**: sessions freeze their archive destination at creation; ticket writes evaluate the active Hub setting on each write (conflicting caller `STAR_HUB_INGEST_*` degrades to `local_only` with `archiveNotice` and never backfills). `dispatchOrigin` and `ticketChangeOrigin` upload when both endpoints report to the same Hub at action time; ticket text pasted into prompts or tool output archives verbatim inside the transcript without creating `ticketChangeOrigin` links.
- **Scoped diagnostics and local export**: `star doctor` scopes `diagnostics.outbox` (`pendingCount`, `pendingBytes`, `ackedCount`, `sync`) strictly to the active `configuredHubUrl` (`0` in `local_only`), with harness rows in `diagnostics.harnesses`. `star export --strict` validates local records only; check `archiveSync` via `star status <sessionId>` (`state: "confirmed"`, `pendingCount: 0`) and verify persisted records via `star-hub turn <turnId>` or `star-hub execution-events --turn <turnId>`.
