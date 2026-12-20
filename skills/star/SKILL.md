---
name: star
description: Drive local coding-agent sessions, manage Markdown ticket graphs, or configure node Hub reporting with `star`.
---

# Star

## Local Markdown ticket graphs

- **Author tickets directly as Markdown**: write each ticket file inside `ticketsDir` (default `issues/`) with YAML frontmatter containing string `id` (leading zeros preserved: `01` and `1` are distinct), `status`, and optional `blocked_by`. Moving, renaming, or editing titles keeps identity intact while `id` stays unchanged; changing `id` creates a separate identity, and reusing an earlier `id` continues that ID's history.
- **Check, locate, update, and sync**: run `star tickets init` to create `star-tickets.json` (which records the graph definition only and does not scan existing ticket contents), `star tickets check` to validate IDs, references, and cycles, `star tickets list` (with `--filter unblocked|blocked` or `--status`) to get `filePath`, verbatim `id`, `status`, and unfinished direct prerequisites before reading the Markdown file directly, and `star tickets status` / `star tickets deps` to update status or dependencies (unfinished prerequisites do not block status updates). Run `star tickets sync` on demand after manual edits when you want to record the current copy; sync records when that version was observed and does not prove initial authorship.

## Managed-session gate and CLI discovery

- **Under `STAR_MANAGED=1`**, `star tickets` (including `star tickets --help` and `--schema`, except `tickets history --turn`) works by default without a daemon or nested-dispatch authorization. Session commands require a session created with `--allow-nested-dispatch` (authorization is per-session and defaults to off for child sessions). `setup`, `daemon`, `star-hub`, and unauthorized top-level `star --help` / `--schema` exit `1` (`MANAGED_RECURSION_FORBIDDEN`) before option parsing—hand restricted operations back to the outer caller.
- **Query live CLI contracts**: run `star --help`, `star <cmd> --help`, `star tickets --help`, and `--schema` to inspect commands, flags, passive vs daemon-starting behavior, and exact JSON schemas.

## Multi-step session workflow

- **Worktree checkout vs local edits**: `--workspace worktree` checks out committed `HEAD` only; copy uncommitted files into `workspace.worktreePath` before `send`, or choose `--workspace inherit` (child sessions sharing a parent's managed worktree via `inherit --cwd <worktreePath>` defer physical reclamation until the last active user session closes).
- **Detached dispatch and multi-axis settlement**: dispatch non-trivial turns with `--detach` and a unique `--request-id` (replayable with `--detach` to recover an ambiguous receipt), then wait via `star wait`. Exit `0` from `wait` means _settled_, not _succeeded_—verify `status`, `replyDeliveryStatus`, `observationGaps`, `error`, and `targetDivergence` together. After `star interrupt`, wait for terminal settlement before editing shared files.
- **Follow-up readiness**: check `star status <sessionId>` before `star send`; when `turnCount > 0 && !nativeContextRecoverable`, harvest workspace changes with `git` and open a fresh session.

## State and reporting boundaries

- **Live Git vs historical markers**: inspect live working-tree files, status, and commits directly with `git` inside the workspace; `baseCommit` and `reclamation` (`commitHash`, `preservedGitRef`) record historical lifecycle boundaries only.
- **Reporting destination and provenance**: sessions freeze their archive destination at creation, whereas ticket writes evaluate the node's active Hub setting on each write (conflicting caller `STAR_HUB_INGEST_*` degrades to `local_only` with `archiveNotice` and never backfills). Structured `dispatchOrigin` and `ticketChangeOrigin` links upload only when both endpoints report to the same Hub at action time; ticket text pasted into prompts or returned by harness tool output archives verbatim inside that session's transcript without creating `ticketChangeOrigin` links.
- **Local export vs Hub confirmation**: `star export --strict` validates local records only; check `archiveSync` (`state: "confirmed"`, `pendingCount: 0`) to confirm Hub delivery (`lastNodeContactAt` tracks node-level contact, not per-turn confirmation).
