---
trigger: always_on
description: Automatically watch CI event-driven via ops github pr-wait / ops wait run after opening a PR, merging into dev, or rerunning a workflow.
---

# Watch CI event-driven

- After calling `github_pr_create`, `github_pr_merge` (when a `dev` → `main` promote PR is opened/updated), or `github_run_rerun`, **immediately** launch the returned `watchCommand` as a single background shell task (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 900`) and end your turn to wake once on pass or fail-fast failure:
  - PR checks: `ops github pr-wait <owner/repo>#<n>` (or `--repo <owner/repo> --pr <n>`)
  - Rerun workflow: `ops wait run <owner/repo> <run-id> --settle 5`
- Do **not** chain `schedule` polling timers or return before attaching a watcher (unless `github_pr_auto_merge` is enabled and no post-merge agent action is needed).
- When the watcher exits non-zero, immediately inspect the failing tail via `github_run_failed_logs` and fix the failure before handing off to the user.
