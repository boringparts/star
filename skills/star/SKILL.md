---
name: star
description: Run, monitor, or recover local coding agent sessions with `star`.
---

# Star

In a Star-managed session (`STAR_MANAGED`), report back to the parent agent. Even `star --help` is blocked.

Check `star <command> --help` for flags and `--schema` for response fields. For diagnostics without starting the daemon, use `star daemon status` or `star doctor --no-refresh`.

## Dispatch

- Choose a harness and model with `star models`. Use `invoke` to start immediately, or `create` then `send` to prepare the workspace first.
- `--workspace worktree` checks out committed `HEAD`, which must contain the selected subdirectory. Copy any required local edits into `workspace.worktreePath` before `send`, or use `--workspace inherit` to work in place.
- The archive destination is fixed at creation. `star setup` takes precedence over the `STAR_HUB_URL` and `STAR_HUB_INGEST_TOKEN` pair at daemon startup. Caller settings must match the active daemon. Without a Hub, or with `--local-only`, data stays local.
- Give each `create`, `invoke`, or `send` a unique `--request-id`. Recover a lost receipt by replaying the same command, ID, and inputs. For `invoke` or `send`, you can add `--detach`. Without a request ID, check `star list --all` before retrying.

## Check the outcome

- `--detach` confirms acceptance. Save `sessionId` and `turnId`. Run `star wait <turnId>` and inspect `turns[].status`, `error`, and `targetDivergence`. Exit 0 includes failed, interrupted, and lost turns. With `--any`, other turns may still be running.
- After `interrupt`, wait for a terminal state before editing shared files. A worker in `stopping` or `unknown` may still write.
- For `unknown`, run `star status <turnId>` to recheck liveness and inspect `unknownReason` and `unknownDetail`. If a forced stop is authorized, `star close <sessionId> --force` can stop a verified single-session worker and mark the turn `lost`.
- Before a follow-up turn, check `star status <sessionId>` for an open session with `nativeContextRecoverable: true`. Otherwise, collect partial work and start a new session.

## Preserve results

Inspect commits, local edits, and untracked files before cleanup. Interruptions leave partial changes in place. `close`, `kill`, and `gc` can remove clean worktrees, including ignored files. Use `--keep-worktree` with `close` or `kill` to retain the checkout.

Export local transcripts with `star export --session <id> --out <dir>` to a new directory or one without `transcript.jsonl` or `attachments`; existing export items are never overwritten (`EXPORT_DESTINATION_EXISTS`), while unrelated files stay intact. `--strict` checks local records only. Verify Hub synchronization separately.
