---
name: github-pr-delivery
description: Deliver a change as a GitHub pull request end-to-end with the ops-github tools - open as draft, keep checks green, respond to review, and merge under the GitOps rules. Use when the user asks to open, update, get reviewed, or merge a PR.
---

# PR delivery

## Open
- Branch names, targets and titles follow `gitops-workflow`: work branches `<user>/<type>/<name>` target `dev`, titles are Conventional Commits.
- For upstream OSS repositories that require a GitHub Discussion before opening a PR or contributing from a fork, inspect/search discussions with `github_discussion_list` and `github_discussion_view`, open or reply with `github_discussion_create` and `github_discussion_comment`, and create a fork via `github_repo_fork`.
- Push the branch locally with git. Then call `github_pr_create` (write tier). It defaults to `draft: true` and returns `{ url, repo, number, draft, watchCommand }` so you immediately see whether `github_pr_edit(draft: false)` is needed before merging.
- Write the body as **Summary** (why), **Changes** (what), **Testing** (evidence), **Risk/Rollback**.

## Keep green
- Wait event-driven instead of chaining `schedule` polling timers: launch `ops github pr-wait <owner/repo>#<n>` in the background (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 900`) and end your turn to wake once when all checks pass or the first check fails. For point-in-time inspection use `github_pr_checks`; for failures follow `github-ci-triage`.
- On repositories with GitHub auto-merge and branch protection enabled, use `github_pr_auto_merge` when no follow-up agent work is needed after merge.

## Review loop
- Read the feedback with `github_pr_view` and `github_issue_view` (PR comments share the issue thread).
- Reply with `github_pr_comment`, summarizing what changed per comment.

## Merge
When checks are green, merge. Check with read tools first:
- `github_pr_view`: not draft, `mergeable` is `MERGEABLE`, `reviewDecision` is not `CHANGES_REQUESTED`. Solo repos need no approving review.
- `github_pr_checks`: every check passes.

A work pull request into `dev`, `qa`, or `staging` is squash-merged by the agent (`github_pr_merge` method `auto`). Do not wait for the user. Merging into `dev` via `github_pr_merge` automatically opens or updates the `chore: release` promote PR (`dev -> main`) with the `main..dev` change summary. Then remove a linked worktree you created, and delete the local work branch (`gitops-workflow`). Environment branches stay.

Whenever `dev` moves ahead of `main`, verify that an open `dev -> main` promote PR exists (never leaving stranded `dev` commits), and either call `github_pr_merge` (`method: "auto"`) for user approval when shipping immediately or surface the ready promote PR URL cleanly.

A pull request into `main` merges only when the user approves `github_pr_merge` (method `auto`) or merges it themselves. On single-branch repositories with no `dev`, `qa`, or `staging` branch, `github_pr_merge` allows squash-merging a user-approved feature PR directly into `main` with typed confirmation (`confirm: "OWNER/REPO#NUMBER"`).

Use `github_pr_close` to close an open pull request without merging (with an optional closing comment or head branch deletion; environment branches are never deleted).

The tool refuses red or pending checks, work branches into `main` when promotion branches exist, and squashed promotions. Branch protection is never bypassed. If merge is blocked, report why without looking for a workaround.
