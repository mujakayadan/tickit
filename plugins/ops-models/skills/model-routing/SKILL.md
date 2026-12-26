---
name: model-routing
description: Choose the Cursor model and effort for a task and its subtasks from the signed-in plan and remaining included usage. Use when starting a substantial task, launching a subagent, or deciding between Composer, Grok and a third-party model.
---

# Model routing

Included Cursor models draw from the subscription pool: Grok 4.7, Grok 4.6, Grok 4.5 and Composer 2.5. Third-party models (Claude, GPT, Gemini, Muse and the rest) are not in that pool. Fast mode is always off. The 500k window is used only when `longContext` is set, the plan allows it, and more than 40% of the included pool remains.

The chat model is the picker. This skill cannot switch it. A subagent model is chosen with the Task `model` argument, and only when the route returns a `taskModel`.

## 1. Read the account

Call `models_account` once per conversation before the first substantial task. It runs `agent about` and `agent models` when the Cursor CLI (`agent`) is installed.

- **Outside Cursor (Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, Copilot):** `ops-models` targets Cursor (`targets: ["cursor"]`) and does not route models for other harnesses. Do not call `models_route` or pass Cursor model slugs (`grok-*`, `composer-*`) in other harnesses — use your active harness's native model and effort controls. When called from a non-Cursor client, `models_route` returns `applicable: false`, `model: null`, and `taskModel: null`.
- **In Cursor when `agent` is missing:** stay on included models at medium effort, and share the `install` guidance from the tool result only if the user is using Cursor. Do not pipe the install script, and do not read Cursor's local auth database.

## 2. Route each task

Call `models_route` with:

- `task`: `routine` (mechanical edits, lookups, one obvious fix), `implementation` (a normal change), `parallel` (independent read-only subtasks), `hard` (architecture, an ambiguous production bug, a security-sensitive change), or `frontier` (the user named a third-party model, or Grok 4.7 at high effort already failed the same hard problem).
- `subagents`: the subagent or model slug ids this session is allowed to launch (for example `grok-4.7-high-fast`, `evp-rd`, `code-reviewer` — letters, digits, hyphens/underscores, `.`, `:`, `+`; never display names with spaces).
- `prefer` when the user named a model.
- `longContext` only when the input cannot fit in 256k.

Then:

- Work on the current chat model when it is in the same family as `model` (Grok or Composer). When it is a third-party model and `billing` is `included`, say once which included model to switch the picker to, and keep going.
- Pass `taskModel` to a subagent only when it is non-null. Otherwise omit `model` so the subagent inherits the chat model. A non-null high-fast id means that was the only high-effort id in the allowlist; pass it, and do not invent one when `taskModel` is null.
- Launch a subagent for `parallel` work or for a `hard` task whose `taskModel` is set. Do the `routine` and `implementation` work in this chat.
- When `billing` is `blocked`, do not call the third-party model. The `reason` says what to use instead.
- When `billing` is `credit`, use the named model for that task only. The route returns credit only when the CLI lists a third-party model. A missing model list stays on an included model.

## 3. Effort

Medium effort is the default. High effort is for `hard` tasks and for `frontier` tasks that stay on Grok, and only when the route's `effort` is `high` (Premium and above, and more than 40% of the included pool remains). Plus keeps effort at medium and has no 500k window. Never turn fast mode on to retry a failure.

## 4. Read hub unavailable on resumed sessions

`ops-models-read` runs on the shared loopback `litemcp serve` read hub (`127.0.0.1:47821`), which exits after its idle timeout (`OPS_HUB_IDLE_TIMEOUT_MS`, default 15 minutes). On a resumed session, the first `models_route` or `models_account` call can hit `ECONNREFUSED` while the hub is stopped or restarting:

1. Start or restart the hub: `ops serve --background` (or `ops serve --restart`), then check `ops status` or `ops doctor`.
2. Reconnect or toggle `ops-models-read` in your harness if it cached the failed connection.
3. If the harness cannot reconnect mid-session, continue on included models at medium effort without blocking the user's task.
