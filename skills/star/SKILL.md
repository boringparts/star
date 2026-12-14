---
name: star
description: >-
  Coordinate local coding-harness sessions with the `star` CLI: prepare
  workspaces, archive intent, and idempotency keys, recover lost receipts,
  separate dispatch acceptance, interrupt `stopping`, `unknown` reconciliation,
  and terminal settlement from task success, and harvest worktree outputs before
  cleanup. Use when calling or troubleshooting `star` from an outer coordinator.
---

# Using `star` for External Session Orchestration

Use `star` to run isolated or shared harness turns across coding agents, while keeping command lookup live and separating durable dispatch acceptance from finished work.

## 1. Check Caller Boundary and Live CLI Contracts First

- **Respect `STAR_MANAGED`:** If running inside a `star`-managed child session (`STAR_MANAGED` set), all `star` CLI commands, queries, and discovery flags are intentionally blocked. Complete your own assigned task and return your report to the outer coordinator instead of calling `star`.
- **Query the installed binary for syntax and JSON shapes:** Run `star --help`, `star <command> --help`, and `star <command> --schema` (or `--schema=input`, `--schema=wire:structured`) right before building unfamiliar commands instead of relying on memory.
- **Know passive vs daemon-starting commands:** `star daemon status`, `star daemon stop`, `star setup`, and `star doctor --no-refresh` never start a stopped daemon. `star doctor` defaults to `--refresh` (auto-starting the daemon and probing harnesses); `star models` and `star quota` default to `--no-refresh` yet still auto-start the daemon on demand.

## 2. Prepare Workspace, Archive Intent, and Request ID Before Dispatching

- **Pick `--workspace` based on committed Git state:**
  - `worktree` checks out committed `HEAD` into a managed directory and **omits uncommitted local edits**; any `--cwd` subdirectory inside the repository must already exist at `HEAD`. Commit required setup first or use `inherit`. If you cannot commit to the current branch yet but still need `worktree` isolation, run `star create ... --workspace worktree`, write the needed files into `workspace.worktreePath`, and then dispatch with `star send`.
  - `inherit` runs directly inside `--cwd` and is never deleted by `close`, `kill`, or `gc`.
- **Resolve archive destination up front:** Check available targets with `star models` (`--refresh` after auth or CLI changes). Persisted `config.json` `defaultHubUrl` (`star setup`) takes precedence over env vars; without a persisted Hub, paired `STAR_HUB_URL` + `STAR_HUB_INGEST_TOKEN` at daemon startup enables ephemeral env archiving, and neither configured defaults to `local_only`. Caller env vars never override a running daemon or persisted Hub—they must form a valid pair matching the daemon's active archive config or fail with `INCOMPLETE_HUB_ENV_PAIR` / `ARCHIVE_DESTINATION_CONFLICT`; `--local-only` is the sole per-session switch for `local_only`. Each session freezes its destination at creation.
- **Supply `--request-id` on every `create`, `invoke`, or `send`:** Receipts survive daemon restarts, `close`, and `gc`, fingerprinted canonically by `{harness, model, effort, workspace, resolved cwd, localOnly}` for `create`, the same tuple plus `prompt` for `invoke`, and `{sessionId, prompt}` for `send` (`--detach` and Git `HEAD` are excluded).

## 3. Recover Lost Receipts Without Duplicate Dispatch

- If a foreground or detached `create`, `invoke`, or `send` fails to return output before you record `sessionId` or `turnId`, **replay the exact same `--request-id` and canonical arguments** (adding `--detach` on `invoke`/`send` retries safely retrieves `{sessionId, turnId, status}` with `reused: true` even when the original call ran in the foreground or `HEAD` moved). Changing canonical arguments (including `--local-only`) or reusing `--request-id` across operations fails with `IDEMPOTENCY_CONFLICT`.
- When no `--request-id` was used, inspect `star list` (with `--include-closed` or `--all` across repositories) before launching replacement work.

## 4. Separate Acceptance, Interrupts, `unknown` Recovery, and Settlement

- **`--detach` confirms dispatch acceptance only:** Detached `invoke` or `send` returns once the turn is durably accepted (`sessionId`, `turnId`). Follow with `star wait <id>` or `star status <id>` to obtain the result.
- **`interrupt` returns `stopping`, not stopped:** A `stopping` response (exit 0) means cancellation was recorded and signaled, not that the worker process has finished exiting. Always wait or check `star status` before editing shared files, collecting worktree artifacts, or reporting that execution ended.
- **No workspace rollback & verify `nativeContextRecoverable` before `send`:** Interrupts and abnormal settlements (`interrupted`, `failed`, `lost`) never roll back partial files already written to the workspace. Before sending a follow-up `star send` (after turn 1), verify via `star status <sessionId>` that `lifecycle` is `open` and `nativeContextRecoverable` is `true`—otherwise extract workspace deliverables and create a new session.
- **`wait` exit `0` means settled, not necessarily `completed`:** `star wait` exits `0` once targets reach a terminal state (`completed`, `interrupted`, `failed`, `lost`). Inspect `turns[].status`, `error`, and `targetDivergence` explicitly; with `--any`, unreturned targets may still be running.
- **Troubleshoot and resolve `unknown` turns:** A turn enters `unknown` (`daemon_restarted`, `dispatch_ack_timeout`, `adapter_stream_disconnected`) when worker exit or stream completion is unconfirmed, keeping `wait` exiting `1` (`blockedByUnknown: true`) and blocking non-forced `close`. Inspect `unknownReason` and `unknownDetail` via `star status <id>` (and `star daemon status` for active stop blockers). Querying `status`, `wait`, or `close` re-verifies worker liveness and settles `unknown` automatically (to a recovered terminal state or `lost`) once the worker process and group exit; to stop a verified single-session worker and settle the turn to `lost` (`lifecycle: aborted`), run `star close <sessionId> --force` or `star kill <sessionId>` (refuses with `ACTIVE_TURN_UNCONFIRMED` or `SHARED_WORKER_FORCE_CLOSE_REFUSED` if stop cannot be verified or the worker is shared).

## 5. Extract Deliverables Before Closing or Reclaiming Worktrees

- Collect committed changes (`git diff`, `cherry-pick`, or branch merge from `workspace.worktreePath`), review any untracked or partial outputs, and capture `star export --session <id> --out <dir>` before calling `star close`, `star kill`, or `star gc`.
- `close` and `gc` remove clean or ignored-only worktrees (preserving unbranched commits on `refs/star/sessions/<sessionId>`) while retaining dirty worktrees; pass `--keep-worktree` on `close`/`kill` if the checkout is still needed for inspection.
- `star export` exports a single local session (`transcript.jsonl` + inline `attachments/`, keeping sibling files and rejecting symlinks); `--strict` validates local exported records only and does not prove Hub synchronization completed.
