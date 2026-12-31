# CLI and configuration

[Tickit](../README.md) · [Setup](setup.md) · [Plugins](plugins.md) · [Safety](safety.md) · [CLI and configuration](reference.md) · [Development](development.md)

## `ops` commands

| Command | What it does |
|---|---|
| `ops status` | Checkout, branch, active host harness and compiled bundles, read hub status, plugin versions, and review settings |
| `ops setup [--optional] [--yes] [--dry-run] [plugin...]` | Installs missing provider CLIs (`pnpm` tools in `~/.ops/tools`; OS packages via `winget` or `brew`) |
| `ops doctor --investigation control\|github [--json]` | Check a single selected read route through the running hub. Verify authenticated tool discovery followed by control_status or github_whoami. Reports include a run identifier, elapsed time, attempt stages and a remedy on failure. Identity data is omitted. |
| `ops doctor [--dir <compiled-dir>] [--json]` | Checks Node `>= 24`, `litemcp`, `OPS_MCP_TOKEN`, read hub `/health`, linked-worktree `pre-commit` / `GIT_CONFIG_COUNT` environment health, optional compiled bundle, config, and sign-in per tier |
| `ops serve [--background\|--stop\|--restart]` | Starts, checks, or stops `litemcp serve --config <suite> --token-env OPS_MCP_TOKEN --token-file ~/.ops/serve.token` |
| `ops worktree add\|list\|remove\|clean ...` | Manages linked worktrees under `$OPS_WORKTREE_ROOT` (or OS temp directory) |
| `ops temp clean <dir> [--dry-run] [--json]` | Safely removes a verified disposable subdirectory strictly inside the OS temp directory (or `$OPS_WORKTREE_ROOT`), refusing roots, symlinks, active git worktrees, `~/.ops`, and CWD |
| `ops wait pr\|vercel\|do\|reports\|event\|publish ...` | Event-driven waiters (`ops github pr-wait`, `ops vercel deploy-wait`, `ops do deploy-wait`, `ops reports watch`, and local hub `/events` waiters) for one-shot background wakeup instead of polling timers |
| `ops reports [--status ...] [--type ...] [--component <name>] [--limit <n>] [--json]` | Lists local suite feedback reports from `~/.ops/feedback/reports.json` |
| `ops reports watch [--debounce <sec>] [--timeout <sec>] [--json]` | Event-driven queue consumer that drains open reports immediately or blocks passively on `control.report.submitted` (hub EventBus + `fs.watch`) and coalesces bursts before waking a maintainer session |
| `ops fs status\|refresh [--semantic] [--limit <n>]` | Inspects or incrementally refreshes the `ops-fs` SQLite index and logs runs to `~/.ops/fs/refresh.log` |
| `ops google login\|youtube-login\|status [...]` | Signs in to Google Workspace via `gog` (optionally chaining YouTube OAuth with `--with-youtube`), runs standalone YouTube OAuth PKCE reusing `gogcli`'s stored Desktop client, or inspects Workspace + YouTube readiness |
| `ops install [--profile <starter\|dev\|full>] [--to <harness>] [--out <dir>] [--no-user-env]` / `ops uninstall` | Sets up `~/.ops/`, `ops` launcher, `serve.token`, `OPS_MCP_TOKEN`, optional plugin profile (`starter` = core 10, `dev` = default lean suite, `full` = all plugins), and compiles target harness bundles |

## `litemcp` commands

- `litemcp inspect <source-dir> [--json]`: inspect canonical `.litemcp/` manifests, MCP servers, hook events, rules, skills, and agents.
- `litemcp compile <source-dir> --to <harness> --out <dir> [--runtime reference|copy] [--bridge-self | --bridge-cmd <cmd>] [--multiplex] [--stdio-env-proxy] [--token-file <path>] [--registry] [--json]`: compile single plugins or suites to any of the 7 harnesses (or `canonical`).
- `litemcp serve --config <path> [--port <n>] [--token-env <ENV>] [--token-file <path>]`: mount `hub.entry` read handlers (`/mcp/<provider>`) plus stdio backends on `127.0.0.1:47821`.
- `litemcp doctor [--dir <compiled-plugins-dir>] [--probe-url <url>]... [--json]`: validate compiled manifests, `.litemcp-hooks.json` dispatchers, target scripts, token sources, and `/health`.
- `litemcp dispatch --manifest <path> [--event <event>] [--concurrency <n>]`: run multiplexed hooks in one process.
- `litemcp mcp-proxy --url <http-url> [--token-env <ENV>] [--token-file <path>]... [--autostart <cmd>] [--health-url <url>]`: stdio-to-HTTP MCP proxy with `0600` token file support and hub autostart.
- `litemcp hook --from <harness> --to <harness> [--event <event>] [--plugin-root <dir>] [--fail-closed] (-- <command...> | --cmd-b64 <b64>)`: single-hook stdin/stdout bridge.

## Configuration reference (`~/.ops/config.json`)

See [config.example.json](../config.example.json) for defaults.

| Key | Default | Purpose |
|---|---|---|
| `providers.<p>.credentials.{read,write}.{env,args}` | `{}` / `[]` | Per-tier CLI identity (`--profile`, `--context`, `GH_CONFIG_DIR`, `--global-config`) |
| `providers.<p>.allowPrivileged` | `false` | Register and permit privileged tools (`OPS_ALLOW_PRIVILEGED=1` for break-glass) |
| `providers.github.scope.owners` | `[]` | Allowed repository owners |
| `providers.vercel.scope.teamId` / `allowedTeams` / `allowedRoots` | `null` / `[]` / `[]` | Team scoping for Vercel API/CLI calls and allowed target directories for `vercel_ai_gateway_key_create` `.env` delivery |
| `providers.vercel.registrant` | `null` | Optional local-only registrant defaults (`firstName`, `lastName`, `phone`, optional `email`/`company`/`address`/`city`/`state`/`zip`/`country`) used by `vercel_domain_buy` |
| `providers.aws.scope.allowedAccounts` / `allowedRegions`, `defaultRegion` | `[]` | Account and region allowlists |
| `providers.digitalocean.scope.protectedTags` / `allowedRoots` | `["production"]` / `[]` | Tags protected from privileged actions and allowed `.env` source roots for `digitalocean_app_secret_set` |
| `providers.scaffold.source` / `ref` | repo GitHub URL / latest tag | Copier template source and ref |
| `providers.scaffold.scope.allowedRoots` | `[]` (anywhere) | Allowed parent folders for new projects |
| `providers.msgraph.scope.allowedRecipientDomains` / `account` / `timeZone` | `[]` / `null` / `null` | Allowed mail/calendar domains, preferred connection, and default time zone |
| `providers.google.scope.allowedRecipientDomains` / `account` / `timeZone` | `[]` / `null` / `null` | Allowed Gmail/Drive/Calendar domains, default account, and time zone |
| `providers.bitwarden.scope.allowedRoots` | `[]` (anywhere) | Allowed target directories for `bitwarden_inject_env` `.env` writes |
| `providers.resend.scope.allowedRoots` | `[]` (anywhere) | Allowed target directories for `resend_api_key_create` `.env` delivery |
| `providers.zenodo.scope.allowedRoots` | `[]` (anywhere) | Allowed source directories for `zenodo_file_upload` (`~/.ops/` always blocked) |
| `providers.mermaid.browserPath` / `providers.latex.engine` | `null` | Browser executable for Mermaid and default TeX engine |
| `providers.{mermaid,latex}.scope.allowedRoots` | `[]` (anywhere) | Allowed read/write roots for rendered assets |
| `thirdPartyMcp.{read,write,privileged,unknown}` | allow / ask / ask / allow | Policy for third-party MCP servers plus `serverOverrides` |
| `thirdPartyMcp.deniedTools` | destructive tool patterns | Snake-case normalized tool regexes always denied |
| `guardrails.shell.overrides` | `{}` | Per-rule overrides (`allow`/`ask`/`deny`); tamper rules stay locked |
| `prompts.blockSecrets` | `true` | Block prompts containing credentials |
| `review.enabled` / `review.lenses.{security,performance,standards,docs}` | `true` / `true` | Turn-end review toggles (`OPS_REVIEW=off` disables for a session) |
| `review.maxRounds` / `minChangedLines` / `maxFiles` / `ignore` | `1` / `3` / `30` / `[]` | Review thresholds and ignored path regexes |
| `memory.harvest.enabled` / `memory.harvest.maxRounds` | `true` / `1` | Turn-end knowledge graph harvest (`OPS_MEMORY_HARVEST=off` disables for a session) |
| `audit.{enabled,dir}` | `true`, `~/.ops/audit` | Redacted JSONL audit log settings |
| `suite.disabledPlugins` | `[]` | Plugins omitted by suite compilation/status (`ops-core` and `ops-control` always load) |
