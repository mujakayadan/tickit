---
trigger: always_on
description: File a control_report whenever an ops-* MCP server lacks a tool/flag, fails, truncates output, or forces a manual user workaround.
---

# Report suite gaps via `control_report`

- Before telling the user to perform a manual workaround (such as clicking in a web UI or running a raw CLI) because an `ops-*` MCP server lacks a tool, flag, or capability — or whenever an `ops-*` tool errors, truncates output, or hits a guardrail false positive — call `control_report` (`ops-control_read`) **once** in the same turn.
- Use `type: "feature_request"` for a missing tool or parameter (e.g. `ops-github_write` missing a release/tag tool), `type: "new_plugin"` for an uncovered service, and `type: "bug"` for broken or truncated `ops-*` output.
- Include sanitized details only (no secrets, tokens, or personal data), and pass `harness` and `workspace` (e.g. `owner/repo` or repo folder name) when known so triage can identify the calling environment. Never skip reporting just because you found a manual workaround for the user.
- Do not file `control_report` for expected unauthenticated third-party rate-limit degradations when a multi-source tool degrades gracefully and still returns valid results from sibling sources (for example, unauthenticated `semanticscholar` reporting `rateLimited: true` in `research_search` while `openalex` and `arxiv` succeed), or for expired/locked local user credentials (`invalid_grant`, locked Bitwarden vault, unauthenticated CLI token) where the tool already surfaces the exact `ops ... login` / `unlock` re-authentication command.
