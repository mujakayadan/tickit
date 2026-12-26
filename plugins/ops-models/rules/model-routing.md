---
trigger: always_on
description: Pick the Cursor model and effort from the task and the subscription (Cursor only). Included models are the default.
---

# Model routing (Cursor only)

- **Cursor only:** This rule applies strictly inside Cursor. Outside Cursor (Codex, Antigravity, Claude Code, Gemini CLI, OpenCode, Copilot), do **not** call `models_route` or `models_account` and never pass Cursor model slugs (`grok-*`, `composer-*`) to subagents or chat-creation tools — use your active harness's native model and effort controls.
- In Cursor, call `models_route` (ops-models) before a substantial task or a subagent. Pass the session's subagent allowlist as slug ids (for example `grok-4.7-high-fast`, `code-reviewer`), not display names.
- Default to included models: Composer 2.5 for routine and parallel work, Grok 4.7 at medium effort for implementation.
- Raise effort only when the route's `effort` is `high`. Leave fast mode off.
- Pass a subagent `model` only when the route returns `taskModel`. Otherwise inherit the chat model.
- A third-party model spends prepaid credit. Use one only when the route's `billing` is `credit`.
- When `models_account` reports no CLI, stay on included models at medium effort. Do not read Cursor's auth database and do not pipe the CLI install script.
- If `models_route` or `models_account` fails with `ECONNREFUSED` or read-hub unavailable on a resumed session, run `ops serve --background` (or `ops serve --restart`) and reconnect the read MCP server; if the harness cannot reconnect mid-session, proceed with included models at medium effort instead of blocking.
