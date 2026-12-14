---
name: star
description: >-
  Coordinate local coding-harness sessions with the `star` CLI: prepare
  workspaces and idempotency keys, recover lost receipts, distinguish dispatch,
  interrupt `stopping`, and terminal settlement from task success, and harvest
  worktree outputs before cleanup. Use when calling or troubleshooting `star`
  from an outer coordinator.
---

# Using `star` for External Session Orchestration

Use `star` to run isolated or shared harness turns across coding agents, while keeping command lookup live and separating durable acceptance from finished work.

## 1. Check Caller Boundary and Live CLI Contracts First

- **Respect `STAR_MANAGED`:** If running inside a `star`-managed child session (`STAR_MANAGED` set), all `star` CLI commands, queries, and discovery flags are intentionally blocked. Complete your own assigned task and return your report to the outer coordinator instead of calling `star`.
- **Query the installed binary for syntax and JSON shapes:** Do not memorize flags, choices, defaults, or JSON fields. Run `star --help`, `star <command> --help`, and `star <command> --schema` (or `--schema=input`, `--schema=wire:structured`) right before building unfamiliar commands.
- **Know passive vs daemon-starting commands:** `star daemon status`, `star daemon stop`, `star setup`, and `star doctor --no-refresh` never start a stopped daemon. By contrast, `star doctor` defaults to `--refresh` (auto-starting the daemon and actively probing harnesses), while `star models` and `star quota` default to cached reads (`--no-refresh`) yet still auto-start the daemon on demand.

## 2. Prepare Workspace, Archive Intent, and Request ID Before Dispatching

- **Pick `--workspace` based on committed Git state:**
  - `worktree` checks out committed `HEAD` into a managed directory and **omits uncommitted local edits**; any `--cwd` subdirectory inside the repository must already exist at `HEAD`. Commit required setup first or use `inherit`.
  - `inherit` runs directly inside `--cwd` and is never deleted by `close`, `kill`, or `gc`.
- **Confirm models and archive intent up front:** Check available targets with `star models` (pass `--refresh` if harness auth or CLI installs just changed). Each session freezes its archive destination at creation (configured Hub, transient `STAR_HUB_URL` + `STAR_HUB_INGEST_TOKEN`, or `--local-only`); later `star setup` changes apply only to newly created sessions.
- **Supply `--request-id` on every `create`, `invoke`, or `send`:** Receipts survive daemon restarts, `close`, and `gc`, making retries safe when combined with `--detach`.

## 3. Recover Lost Receipts Without Duplicate Dispatch

- If a `create`, `invoke`, or `send` invocation is interrupted, truncated, or lost before you record `sessionId` or `turnId`, **replay the exact same `--request-id` and canonical arguments** rather than creating a fresh request ID. Exact replays return the existing receipt (`reused: true`), whereas changing arguments such as `--workspace`, `--model`, `--prompt`, or `--local-only` triggers an idempotency conflict.
- When no `--request-id` was used, inspect existing sessions with `star list` (adding `--include-closed` or `--all` across repositories) before launching replacement work.

## 4. Separate Acceptance, Interrupt Signaling, Waiting, and Outcome

- **`--detach` confirms queuing only:** Detached `invoke` or `send` returns once the turn is durably accepted (`sessionId`, `turnId`). Follow with `star wait <id>` or `star status <id>` to obtain the result.
- **`interrupt` returns `stopping`, not stopped:** A `stopping` response (exit 0) means cancellation was recorded and signaled, not that the worker process has finished exiting. Always wait or check `star status` before editing shared files, collecting worktree artifacts, or reporting that execution ended.
- **`wait` exit `0` means settled, not necessarily `completed`:** `star wait` exits `0` once targets leave active states—including `failed`, `interrupted`, or `lost`. Inspect `turns[].status`, `error`, and `targetDivergence` explicitly; with `--any`, unreturned targets may still be running. Any `unknown` turn keeps `wait` exiting `1` and blocks non-forced closure until settled or resolved.

## 5. Extract Deliverables Before Closing or Reclaiming Worktrees

- Collect committed changes (`git diff`, `cherry-pick`, or branch merge from `workspace.worktreePath`), review any untracked outputs, and capture `star export --session <id> --out <dir>` before calling `star close`, `star kill`, or `star gc`.
- `close` and `gc` remove clean or ignored-only worktrees (preserving unbranched commits on `refs/star/sessions/<sessionId>`) while retaining dirty worktrees; pass `--keep-worktree` on `close`/`kill` if the checkout is still needed for inspection.
- `star export` exports a single local session cleanly (`transcript.jsonl` + inline `attachments/`, keeping sibling files and rejecting symlinks); `--strict` validates local exported records only and does not prove Hub synchronization completed.
