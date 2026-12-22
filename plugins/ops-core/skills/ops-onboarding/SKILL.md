---
name: ops-onboarding
description: Set up, finish setting up or troubleshoot the ops plugin suite on this machine - missing CLIs, provider sign-ins, per-tier credentials (read-only vs write) for gh, doctl, aws, vercel and Microsoft Graph, scope fences in ~/.ops/config.json, privileged-action enablement, and read server connection problems. Use when the user asks to set up or onboard the suite or a plugin, when `ops doctor` or `litemcp doctor` reports failures, or when ops-* MCP tools fail with "not found", auth or connection errors.
---

# Ops plugin onboarding

A machine without the suite starts with the bootstrap in the repository's `AGENTS.md` (prerequisites including `litemcp`, clone, `ops install --to <harness>`, `ops setup`, `litemcp serve`, and harness restart). Once the compiled suite is loaded, this skill takes over.

## Setup loop

1. Run `ops doctor --dir <compiled-bundle-dir> --json` (omit `--dir` if checking host CLIs and hub only, or run `litemcp doctor --dir <compiled-bundle-dir> --probe-url http://127.0.0.1:47821/health --json` directly for bundle verification). Every `ops doctor` row that isn't `OK` has a `fix`.
2. Apply fixes yourself: `ops setup <plugin> --yes` for missing CLIs (`--optional` for feature-only tools), `ops serve --restart` (or restarting `litemcp serve --config <suite> --token-env OPS_MCP_TOKEN --token-file ~/.ops/serve.token`) for the shared read hub, and `ops install --to <harness>` (or `litemcp compile`) for compiled bundles and `~/.ops/serve.token`.
3. Hand sign-ins to the user when the fix needs a browser, device code or pasted token (`in your terminal: <command>`). Ask them to run it in their terminal. Never take a token in chat. Exception: Microsoft Graph sign-in or re-consent may use `ops msgraph login` (or `login-browser.ts`) plus `cursor-ide-browser` for the Entra consent page only (see `msgraph-setup`); MFA and passwords stay with the user.
4. Run the doctor again until no `FAIL` remains for the providers the user wants. Skipped providers can stay failing; say which.
5. Verify from chat: call `control_status` and, for each signed-in provider, its `onboarding.whoami` read tool (for example `github_whoami`).
6. Set the user profile if `control_profile_get` returns none: ask with AskQuestion which expertise level describes the user (senior software engineer, software engineer, technical, not technical) and their role, then save it with `control_profile_set`. Every later conversation starts with it.

Each provider declares its install recipes in `provider.ts` (`setup`) and, where it needs a sign-in or a local toolchain, its readiness tool and sign-in command (`onboarding`). That is where the doctor's fixes come from. Microsoft 365 also needs an Entra app: follow `msgraph-setup`.

## Credential model

Each provider has two MCP servers:
- `ops-<p>-read` uses the **read** credentials and runs in the shared `litemcp serve` hub (`scripts/hub.ts`).
- `ops-<p>-write` uses the **write** credentials over per-harness stdio, and also runs privileged tools when they are enabled.

Credentials never live in harness MCP config files. They come from the provider CLI's own login, selected per tier in `~/.ops/config.json` → `providers.<p>.credentials.{read,write}` via `env` and/or extra CLI `args`. Without that, both tiers use the default login, which works but isn't least privilege.

You can't edit `~/.ops/config.json` (the guardrails deny it). Ask what the user wants, draft the JSON, and have them paste it. Only review settings and enabled plugins go through you, with `control_review_set` and `control_plugin_set`.

## Recommended least-privilege setup

| Provider | Read tier | Write tier |
|---|---|---|
| GitHub | fine-grained PAT (read-only) in a separate gh config dir: `env: {"GH_CONFIG_DIR": "~/.ops/gh-read"}`, then `GH_CONFIG_DIR=~/.ops/gh-read gh auth login` | default `gh auth login` |
| DigitalOcean | custom-scoped read token: `doctl auth init --context ops-read`, `args: ["--context","ops-read"]` | `doctl auth init --context ops-write`, `args: ["--context","ops-write"]` |
| AWS | SSO profile with ReadOnlyAccess: `args: ["--profile","acme-readonly"]` | scoped deploy role: `args: ["--profile","acme-deployer"]` |
| Vercel | `args: ["--global-config","~/.ops/vercel-read"]` + `vercel login` with that flag | default `vercel login` |
| Microsoft Graph | active connection in `~/.ops/msgraph/connections.json` via `ops msgraph login` / `msgraph-setup` (or `providers.msgraph.account`) | same; writes rely on approvals and `msgraph.scope.allowedRecipientDomains` |

Also set scope guards: `github.scope.owners`, `vercel.scope.teamId`, `aws.scope.allowedAccounts` / `allowedRegions`, `digitalocean.scope.protectedTags`, `msgraph.scope.allowedRecipientDomains`.

## Privileged actions
Privileged actions are disabled by default. To enable them for one provider, set `providers.<p>.allowPrivileged: true`. For a temporary break-glass session, set `OPS_ALLOW_PRIVILEGED=1` in the harness environment. Both are audited. After changing either, restart or reconnect the MCP servers in the host harness.

## Troubleshooting
- **Tool says a CLI was not found:** `ops setup <plugin> --yes`. The servers find new installs on the next call.
- **`ops` itself is not found:** run `node scripts/ops.ts install` in the suite checkout and open a new terminal.
- **Read tools fail to connect (`ECONNREFUSED`) or return 401:** read tiers run on the shared `litemcp serve` hub (`127.0.0.1:47821`), which stops after its idle timeout (`OPS_HUB_IDLE_TIMEOUT_MS`, default 15 minutes) so resumed sessions may hit `ECONNREFUSED`. Run `ops serve --background` (or `ops serve --restart`), then verify with `ops status` / `ops doctor` and `litemcp doctor --dir <compiled-dir> --probe-url http://127.0.0.1:47821/health` that the hub is up and `OPS_MCP_TOKEN` matches `~/.ops/serve.token`. After a fresh install, quit and reopen your harness completely so it inherits `OPS_MCP_TOKEN` (on Antigravity with `--stdio-env-proxy`, `litemcp mcp-proxy` reads `--token-file ~/.ops/serve.token` and `--autostart`s the hub automatically). Inspect `~/.ops/serve.log` for startup or auth diagnostics.
- **A read server shows an error in the harness while `litemcp doctor` says the hub is up:** the harness connected while `litemcp serve` was down or restarting and did not retry. Reload or toggle that MCP server in the harness, or restart the harness session.
- **The read tier shows the same identity as the write tier:** the per-tier credentials aren't configured, so both tiers use the default login.
- **Audit records** are in `~/.ops/audit/YYYY-MM-DD.jsonl`, with secrets redacted.

## Sessions

A topic is one folder opened in your local editor or CLI harness. Follow `workspace-sessions` for local vs. remote session boundaries and multi-agent worktree isolation.
