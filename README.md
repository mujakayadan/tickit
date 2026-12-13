<p align="center">
  <img src="docs/assets/hero.svg" alt="tickit: Least-privilege operations toolkit for AI coding agents across 7 harnesses" width="100%" />
</p>

<p align="center">
  <a href="#get-started"><strong>Quick Start</strong></a> ·
  <a href="#whats-inside"><strong>26 Plugins</strong></a> ·
  <a href="#harness-support-and-capability-matrix"><strong>7 Harnesses</strong></a> ·
  <a href="#per-harness-setup"><strong>Setup</strong></a> ·
  <a href="https://github.com/mujakayadan/tickit"><strong>Star on GitHub</strong></a>
</p>

<p align="center">
  <a href="https://github.com/mujakayadan/tickit/stargazers">
    <img src="https://img.shields.io/github/stars/mujakayadan/tickit?style=for-the-badge&color=FE428E&logo=github" alt="GitHub Stars" />
  </a>
  <a href="https://github.com/mujakayadan/tickit/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/mujakayadan/tickit/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=CI" alt="CI status" />
  </a>
  <img src="https://img.shields.io/badge/Node-%3E%3D24-339933?style=for-the-badge&logo=nodedotjs&logoColor=white" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/Plugins-26-30A2FF?style=for-the-badge" alt="26 Plugins" />
  <img src="https://img.shields.io/badge/Runtime_Deps-0-1A1B27?style=for-the-badge" alt="Zero runtime dependencies" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-FE428E?style=for-the-badge" alt="MIT License" />
  </a>
</p>

---

AI coding agents become dramatically more useful when they can inspect your cloud deploys, open PRs, check calendars, search literature, and render diagrams, **as long as they cannot accidentally drop a database, leak a secret, or push straight to `main`**.

**`tickit`** is a 26-plugin least-privilege operations suite built on [litemcp](https://github.com/mujakayadan/litemcp). Every provider splits read tools (served once on a fast loopback HTTP hub) from write and privileged tools (guarded by schema validation, path allowlists, fail-closed hooks, and typed confirmation), and compiles natively to **Cursor**, **Antigravity**, **Claude Code**, **Codex**, **Gemini CLI**, **OpenCode**, and **GitHub Copilot**.

<p align="center">
  <img src="docs/assets/architecture.svg" alt="tickit 26-plugin least-privilege architecture" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Tiered Read / Write / Privileged MCPs</h3>
      <p>138 side-effect-free read tools run on one shared loopback HTTP hub with zero prompts. 86 write and privileged tools run over stdio with strict JSON schemas, scope allowlists, and explicit confirmation.</p>
    </td>
    <td width="50%" valign="top">
      <h3>Fail-Closed Guardrails &amp; Audit Trail</h3>
      <p>Block secret leaks in prompts, stop destructive shell commands and direct pushes to <code>main</code>/<code>dev</code>, govern third-party MCP servers, and log redacted JSONL audit trails automatically.</p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>4 Automatic Turn-End Reviewers</h3>
      <p>Whenever code or docs change, targeted review lenses check <strong>security</strong>, <strong>performance</strong>, <strong>clean-code standards</strong>, and <strong>documentation freshness</strong> before you commit.</p>
    </td>
    <td width="50%" valign="top">
      <h3>Persistent Memory, Diagrams &amp; Scaffolds</h3>
      <p>Includes a local SQLite knowledge graph, FTS5 filesystem index, Copier project templates, LaTeX/TikZ and Mermaid renderers, and academic paper + Zenodo DOI publishing workflows.</p>
    </td>
  </tr>
</table>

<h2 id="whats-inside">What's inside</h2>

[`.litemcp/suite.json`](.litemcp/suite.json) declares the full 26-plugin suite and its shared read-hub entrypoint ([`scripts/hub.ts`](scripts/hub.ts)):

- **External providers:** `ops-github`, `ops-digitalocean`, `ops-vercel`, `ops-aws`, `ops-msgraph`, `ops-google`, `ops-bitwarden`, `ops-inhouse`, `ops-yarba`, `ops-zenodo`, and `ops-rea` (pinned `rea-agents` MCP bridge).
- **Scaffolding and architecture:** `ops-scaffold` generates Python, TypeScript, and Java projects from Copier templates ([Scaffolders](#scaffolders)); `ops-architecture` writes `ARCHITECTURE.md`, ADRs, `docs/runbook.md`, `TODO.md`, and cloud icon diagrams ([Architecture and delivery plans](#architecture-and-delivery-plans)).
- **Diagram and paper authoring:** `ops-mermaid` and `ops-latex` render Mermaid diagrams, LaTeX documents, and TikZ figures with local preview PNGs ([Authoring](#authoring-mermaid-and-latex)).
- **Guardrails and control plane:** `ops-core` enforces secret blocking, [safety guardrails](#safety-guardrails), third-party MCP policies, audit logging, and the operating-model rule; `ops-control` inspects suite status, audits, reviews, enabled plugins, user profiles, and feedback reports, and ships the `suite-maintainer` agent and workflow ([Suite control](#suite-control)).
- **Automatic code review:** `ops-security`, `ops-performance`, `ops-standards`, and `ops-docs` record edits and prompt targeted turn-end reviews ([Automatic code review](#automatic-code-review)).
- **Knowledge, research, and routing:** `ops-memory` keeps a scoped knowledge graph, `ops-fs` maintains a local SQLite + FTS5 filesystem tree index, `ops-oss` vets open-source packages and repos, `ops-research` searches OpenAlex, arXiv, and Semantic Scholar, and `ops-models` advises on model and effort selection.

## Get started

On any machine with a supported coding harness, tell the agent:

> Set up https://github.com/mujakayadan/tickit on this machine.

The agent follows [AGENTS.md](AGENTS.md#set-up-the-suite-on-this-machine): it verifies Git, Node `>= 24`, `pnpm`, and `litemcp`, clones the repo, runs `ops install` and `ops setup`, compiles bundles for your active harness, starts the shared read hub via `litemcp serve`, and verifies everything with `ops doctor` and `litemcp doctor`. You approve prompts, restart your harness session so it picks up `OPS_MCP_TOKEN`, and complete provider sign-ins in your terminal (never paste credentials in chat).

## Harness support and capability matrix

`tickit` compiles cleanly to all 7 `litemcp` target harnesses. Hook enforcement depends on whether the host harness supports lifecycle hooks:

| Harness | Mode | Lifecycle hooks | Rules & skills | MCP transport & safety |
|---|---|---|---|---|
| **Cursor** | **Guarded** | Full (`litemcp dispatch` multiplexed `sessionStart`, `beforePrompt`, `beforeShell`, `beforeMcp`, `afterShell`, `afterMcp`, `afterFileEdit`, `stop`) | compiled Cursor rules, `skills/`, `agents/` | Shared HTTP read hub + stdio write/privileged servers + fail-closed client hooks |
| **Antigravity** | **Guarded** | Full (`litemcp dispatch` multiplexed `PreToolUse`, `PostToolUse`, `BeforeAgent`, `AfterAgent`, `SessionStart`) | `rules/*.md`, `skills/`, `agents/` | `--stdio-env-proxy` (`litemcp mcp-proxy --autostart`) + stdio write servers + fail-closed client hooks |
| **Claude Code** | **Guarded** | Full (`hooks/hooks.json` via `litemcp hook --from claude-code`) | `rules/*.md`, `skills/`, `agents/` | Loopback HTTP read hub (`.mcp.json`) + stdio write servers + fail-closed client hooks |
| **Gemini CLI** | **Guarded** | Full (`hooks/hooks.json` `BeforeTool` / `AfterTool` / `SessionStart` / `BeforeAgent` / `AfterAgent` via `litemcp hook`) | `GEMINI.md`, `skills/`, `agents/` | Loopback HTTP read hub (`gemini-extension.json`) + stdio write servers + fail-closed client hooks |
| **Codex** | **Native** | Full (`hooks/hooks.json`, Codex event names, bridged through `litemcp hook`) | `skills/`, `.codex/agents/*.toml` (synced to `~/.codex/agents/`), workspace `AGENTS.md` | Native plugin manifest + `.mcp.json`; bearer tokens use Codex environment references; server-side schema, scope, and `confirm` checks enforce safety |
| **OpenCode** | **Guarded** | Full (`.opencode/plugins/litemcp-hooks.js` `tool.execute.before` / `tool.execute.after` via `litemcp hook`) | `AGENTS.md`, `.opencode/skills/`, `.opencode/agents/` | Loopback HTTP (`{env:OPS_MCP_TOKEN}`) + local write servers (`opencode.json`) + fail-closed JS plugin hooks |
| **Copilot** | **Guarded** | Full (`.github/hooks/hooks.json` `preToolUse` / `postToolUse` / `sessionStart` / `userPromptSubmitted` / `sessionEnd` via `litemcp hook`) | `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `.github/skills/`, `.github/agents/*.agent.md` | Loopback HTTP + stdio write servers (`.vscode/mcp.json`) + fail-closed client hooks |

Every `write` and `privileged` tool also runs strict JSON-schema validation, path traversal guards, provider `scope` allowlists, and typed `confirm` verification inside the MCP server itself. Codex loads bundled hooks only after the user trusts the local plugin.

## Per-harness setup

### 1. Prerequisites and workstation init

Install **Git**, **Node.js `>= 24`**, **pnpm**, and **`litemcp`**, then clone `tickit` and initialize `~/.ops/`:

```sh
git clone https://github.com/mujakayadan/tickit.git ~/code/tickit
cd ~/code/tickit

# Inspect the canonical suite manifest and all 26 plugins
litemcp inspect .

# Initialize ~/.ops/ (config.json, 0600 serve.token, OPS_MCP_TOKEN, ops launcher)
node scripts/ops.ts install

# Install missing provider CLIs (gh, doctl, aws, vercel, mermaid-cli, uv, ...)
ops setup --yes
```

Start the shared loopback read hub (or let `ops serve --background` / `litemcp mcp-proxy --autostart` manage it):

```sh
litemcp serve --config ~/code/tickit --token-env OPS_MCP_TOKEN --token-file ~/.ops/serve.token
```

### 2. Compile and verify per harness

Run `ops install --to <harness>` (which wraps `litemcp compile` with the suite defaults) or copy the exact `litemcp` commands below. If `litemcp` is not globally on `PATH`, add `--bridge-self` when invoking `node <path-to-litemcp/src/cli.ts> compile ...` so generated hook commands embed the local Node entrypoint.

#### Cursor

```sh
ops install --to cursor
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to cursor --out ~/.cursor/plugins/local --bridge-self --multiplex
litemcp doctor --dir ~/.cursor/plugins/local --probe-url http://127.0.0.1:47821/health
```

#### Antigravity

```sh
ops install --to antigravity
# Equivalent litemcp compile (rewrites env-gated HTTP read servers to zero-prompt mcp-proxy with hub autostart):
litemcp compile ~/code/tickit --to antigravity --out ~/.gemini/config/plugins --bridge-self --multiplex --stdio-env-proxy --token-file ~/.ops/serve.token --autostart-hub
litemcp doctor --dir ~/.gemini/config/plugins --probe-url http://127.0.0.1:47821/health
```

#### Claude Code

```sh
ops install --to claude-code
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to claude-code --out ~/.claude/plugins/tickit --bridge-self
litemcp doctor --probe-url http://127.0.0.1:47821/health
```

#### Gemini CLI

```sh
ops install --to gemini-cli
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to gemini-cli --out ~/.gemini/extensions/tickit --bridge-self
litemcp doctor --probe-url http://127.0.0.1:47821/health
```

#### Codex (Native)

```sh
ops install --to codex
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to codex --out ~/.codex/tickit
litemcp doctor --probe-url http://127.0.0.1:47821/health
```

`ops install --to codex` compiles native plugin bundles, registers them in `~/.agents/plugins/marketplace.json`, and installs them with `codex plugin add`. Restart Codex after compiling so the desktop app reloads the bundles. Review and trust local hooks in Codex when prompted; hook execution depends on that trust decision.

#### OpenCode (Guided)

```sh
ops install --to opencode
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to opencode --out ~/.config/opencode/tickit
litemcp doctor --probe-url http://127.0.0.1:47821/health
```

#### Copilot (Guided)

```sh
ops install --to copilot
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to copilot --out ~/.github/tickit
litemcp doctor --probe-url http://127.0.0.1:47821/health
```

Restart your harness session after setting `OPS_MCP_TOKEN`, then run `ops doctor` to verify CLIs, credentials per tier, and read-hub `/health`.

## Architecture

```mermaid
flowchart LR
  A["Active Harness"] -->|"tool / shell / prompt event"| H{"litemcp dispatch / hooks<br/>(Guarded harnesses)"}
  H -->|"deny"| X["Blocked + reason"]
  H -->|"ask"| U["User approval"]
  H -->|"allow"| S["ops-p-read (HTTP hub) / ops-p-write (stdio)"]
  U --> S
  S --> V["Schema validation<br/>typed confirm<br/>scope policy"]
  V --> C["Provider CLI / API<br/>argv only, no shell<br/>per-tier credentials"]
  C --> R["Redact + truncate"] --> A
  S -.-> L[("~/.ops/audit/*.jsonl")]
  H -.-> L
```

### Risk tiers

| Tier | Server | Hook decision | Extra controls |
|---|---|---|---|
| `read` | `ops-<p>-read` | `allow` | Read-only credentials; generic gateways (`*_api_get`, `aws_readonly_call`) block secret-returning endpoints |
| `write` | `ops-<p>-write` | `ask` (human `summarize` line) | Write credentials; drafts by default (PRs), preview-only redeploys |
| `privileged` | `ops-<p>-write` (when opted in) | `deny` unless `allowPrivileged`, then `ask` | `confirm` must match the exact target (for example `acme/app#42`, `promote:dpl_x`) |

Deliberately omitted as tools: repo, project, cluster, or database deletion, instance termination, stack deletion, and secret value reads. Shell guards deny the CLI equivalents.

### Defense in depth

1. **Credential separation.** Read and write tiers use separate CLI identities configured in `~/.ops/config.json`.
2. **Tool surface.** Read handlers never register write tools, and privileged tools stay unregistered unless `allowPrivileged` is enabled. Read tiers run in one shared loopback HTTP hub (`litemcp serve` loading [`scripts/hub.ts`](scripts/hub.ts)); write tiers run on per-harness `stdio`.
3. **Hooks.** Guarded harnesses evaluate canonical `beforePrompt`, `beforeShell`, and `beforeMcp` hooks via `litemcp dispatch` / `litemcp hook`, failing closed on crash or timeout.
4. **Server checks.** Every server enforces JSON-schema validation (`additionalProperties: false`, anchored patterns, flag-injection checks), path traversal containment, typed confirmation, and scope allowlists inside `callTool`, protecting both Guarded and Guided harnesses.
5. **Output hygiene.** Tokens, keys, URL credentials, and secret fields are redacted and large outputs are truncated.
6. **Audit.** Every MCP call, hook decision, and shell command logs redacted metadata to `~/.ops/audit/YYYY-MM-DD.jsonl`.

See [ARCHITECTURE.md](ARCHITECTURE.md) and [docs/runbook.md](docs/runbook.md) for the full system design, threat model, and operational runbooks.

## Repository layout

```text
.litemcp/suite.json              # canonical 26-plugin suite manifest + hub.entry
packages/core/                   # shared core (vendored into plugins/*/lib/core/)
plugins/
  ops-core/                      # cross-cutting guardrails, rules, skills, ops-investigator
  ops-control/                   # suite control, audit/review queries, feedback intake, suite-maintainer
  ops-<name>/                    # one plugin; .litemcp/suite.json is the inventory
    .litemcp/plugin.json         # canonical plugin metadata
    provider.ts                  # tools, shell rules, setup recipes, onboarding
    mcp.json                     # ops-<name>-read (HTTP) / ops-<name>-write (${PLUGIN_ROOT} stdio)
    hooks/hooks.json             # CanonicalHookEvent entries
    rules/*.md                   # canonical rules (trigger, globs, description)
    skills/*/SKILL.md
    evals/                       # policy cases; contract and agent cases for providers
    lib/core/                    # generated by `pnpm run sync`
AGENTS.md                        # machine setup and contributor guide
copier.yml                       # scaffold questions and template rules
templates/
  python/ typescript/ java/      # rendered project trees (*.jinja files are templated)
  _shared/                       # include-only fragments and engineering standards
evals/run.ts                     # policy, contract, and live agent eval runner
scripts/
  hub.ts                         # in-process read hub module loaded by `litemcp serve`
  ops.ts                         # terminal wrapper (status, setup, doctor, serve, worktree, install)
  validate.ts                    # validates .litemcp/suite.json, plugin.json, hooks, rules, mcp.json
  sync-core.ts                   # syncs packages/core/ -> plugins/*/lib/core/
  sync-standards.ts              # syncs templates/_shared/standards/ -> review plugin rules/*.md
```

Plugins are self-contained because `packages/core/` is vendored into `lib/core/`. CI (`pnpm run check`) fails if `lib/core/` or generated rules drift from their sources.

## Safety guardrails

`ops-core` checks every agent shell command, prompt, and MCP call before execution (`plugins/ops-core/hooks/guardrails.ts`). **Deny** covers irreversible data loss and attempts to disable safety controls; **Ask** covers risky actions that may be intentional.

| Area | Denied | Asks |
|---|---|---|
| Git | `reset --hard`, `clean -f`, discarding changes (`checkout -- .`, `restore`, `switch --discard-changes`), `stash drop/clear`, reflog expiry, `gc --prune=now`, `filter-branch`/`filter-repo`, `push --mirror`, force-pushing or deleting environment branches; pushing to `main`/`dev`/`qa`/`staging`, committing on environment branches, creating branches not named `<user>/<type>/<name>` | other force pushes and remote deletes, `branch -D`, `--no-verify`, changing `core.hooksPath`, `lfs migrate import/export` |
| Databases | `DROP DATABASE/SCHEMA/TABLE/ROLE`, `TRUNCATE`, `DELETE` without `WHERE`, `FLUSHALL`, `dropDatabase()`, `dropdb`; destructive resets in Prisma, Rails, Laravel, Alembic (`downgrade base`), Flyway, Django, Supabase, EF, Liquibase; managed DB deletes; `docker compose down -v`; deleting Kubernetes namespaces, PVCs, or `--all` | `UPDATE` without `WHERE`, `ALTER TABLE ... DROP`, migration rollbacks, `docker system prune`, other `kubectl delete` |
| Infrastructure | `terraform`/`tofu`/`pulumi`/`cdk`/`sst destroy` | `apply -auto-approve`, `state rm/mv`, `pulumi up --yes` |
| Filesystem & system | recursive deletes of `/`, `~`, `.`, `..`, `*`, `.git`, drive roots, or system folders; disk formatting and `dd` to devices; secure erase; shutdown and reboot; killing every process; disabling Defender, firewalls, or SELinux; deleting registry keys | `curl ... \| sh`, `irm ... \| iex`, `Set-ExecutionPolicy Bypass` |
| Releases & secrets | | `npm`/`pnpm`/`uv`/`cargo` publish, `gradlew publish`, `docker push`, reading SSH, AWS, kube, or Docker credential files, printing access tokens |
| Tampering | writing to or removing `~/.ops/config.json`, the audit log, hook configs, or installed plugins; setting `OPS_ALLOW_PRIVILEGED` or `OPS_CONFIG` | |

For MCP tools that execute commands or SQL (`execute_sql`, `run_query`, `run_session_command`, ...), the same rules scan every string in the tool input. Third-party tools matching `delete_project`, `drop_database`, or `destroy_cluster` are denied (`thirdPartyMcp.deniedTools`). Text-only commands (`rg "DROP TABLE"`, `git log --grep ...`, `echo`) and commit, PR, and issue message text are ignored to avoid false positives. Relax individual rules in `guardrails.shell.overrides` in `~/.ops/config.json` (for example `{ "git-reset-hard": "ask" }`); tamper rules cannot be relaxed.

## GitOps

Every repository follows one branch and release flow:

| Branch | Role | Receives | Merge method |
|---|---|---|---|
| `main` | production | PRs from `dev` (or `qa`/`staging`), Dependabot | merge commit (user approves `github_pr_merge`, or merges it) |
| `dev` | integration | PRs from `<github-user>/<type>/<kebab-name>` branches | squash (agent merges features) |
| `qa`, `staging` | optional (when asked) | promotions | merge commit |

Work branch types are `feat`, `fix`, `chore`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `style`, `revert`, and `hotfix`. PR titles follow Conventional Commits, and each PR covers one concern. Concurrent agents isolate work in linked git worktrees: `ops worktree add <user>/<type>/<name>` creates `$OPS_WORKTREE_ROOT/<repo>/<user>/<type>/<kebab>` (or `<tmpdir>/ops-worktrees/...` when unset). After a PR merges, remove the worktree and delete the local work branch. When suite plugins or `scripts/hub.ts` change on `dev`, run `ops serve --restart` and recompile active harness bundles so running processes match `HEAD`.

The flow is enforced in layers:
- **CI:** `pr-policy` checks the target branch, work branch name (user prefix matches PR author), and Conventional Commit title.
- **Local hooks:** `prek` blocks direct commits to environment branches and runs formatting/typecheck on commit and Vitest on push.
- **Guardrails:** `ops-core` denies commits or pushes to environment branches and malformed branch names; `github_pr_merge` refuses red checks, work branches targeting `main`, and squashed promotions.
- **Rulesets:** `github_repo_bootstrap` configures branch protections, required checks, and merge methods.

Releases run via `.github/workflows/release.yml` on `main`: when a promote PR (`dev -> main`) lands, it computes the next `vX.Y.Z` tag and GitHub release from Conventional Commits without reverse commits to `main`. Docker projects also publish `ghcr.io/<owner>/<repo>:X.Y.Z` and `:latest` with provenance (`:dev` and `:sha-<short>` on `dev`).

## Sessions

Every supported harness keeps local sessions tied to the workspace folder opened on your machine. Keep each topic in its own folder under a dedicated code root rather than moving or renaming active workspace folders, and avoid opening a parent shelf folder as one mixed workspace. When two agents work in the same repository at the same time, isolate the second agent in a linked worktree (`ops worktree add`) rather than sharing a working tree. The `workspace-sessions` skill (`ops-core`) documents local vs. remote agent sessions across harnesses.

## Providers

### Microsoft 365 (`ops-msgraph`)

`ops-msgraph` calls the Microsoft Graph REST API v1.0 directly over Node `fetch()` with OAuth2 v2 PKCE (`S256`) and rolling 90-day refresh tokens (`offline_access`) stored in `~/.ops/msgraph/connections.json` (`mode 0600`).
- **Read:** identity (`msgraph_whoami`, `msgraph_connection_list`), mail list/get/folders, people search, calendars, events (recurrences expanded), meeting-time suggestions, joined teams, channels, chats, and messages.
- **Write (always approved):** send, draft (up to 10 attachments, 25 MB each; Graph upload sessions above 3 MB; `msgraph_mail_attach`), reply, forward, move, mark mail; create, update, respond to, and cancel events; post Teams chat/channel messages and thread replies; `msgraph_connection_use` to switch active connections. Nothing hard-deletes.
- **Accounts:** `ops msgraph login` (or `node plugins/ops-msgraph/login-browser.ts`) per account (pure-Node PKCE browser flow by default or `--authType deviceCode` fallback; supports both personal MSA and work/school; Teams requires work/school) and `ops msgraph status` to check readiness. `msgraph_connection_use` or `providers.msgraph.account` selects the active account.
- **Guards:** `providers.msgraph.scope.allowedRecipientDomains` fences recipients, `providers.msgraph.scope.allowedRoots` fences attachments (with `~/.ops` always blocked), `secret-file-read` blocks shell reads under `~/.ops/msgraph/`, and message/event bodies are treated as untrusted data. See `msgraph-setup` and `m365-assistant`.

### Google (`ops-google`)

`ops-google` acts on Gmail, Google Calendar, contacts (People), Meet, and Drive via [gog](https://gogcli.sh/) (`gog`).
- **Read:** identity and auth list, Gmail search/get/labels, contacts search, calendars, events, free/busy, Meet space get/history/participants, Drive list/search/get/tree.
- **Write (always approved):** send, draft, reply, forward, trash, archive, and mark mail; create, update, respond to, and delete events; create/update/end Meet spaces; create Drive folders, share, and trash files.
- **Accounts:** `gog auth credentials`, then `gog auth add you@example.com --services gmail,calendar,drive,contacts,people,meet`. `providers.google.account` or the `account` parameter selects a mailbox.
- **Guards:** `providers.google.scope.allowedRecipientDomains` fences Gmail, invitations, and Drive shares. See `google-setup` and `google-assistant`.

### Bitwarden (`ops-bitwarden`)

`ops-bitwarden` interacts with Bitwarden vaults through the [Bitwarden CLI](https://bitwarden.com/help/cli/) (`bw`) using `BW_SESSION` from the host `process.env` only.
- **Read (metadata only):** vault status (`bitwarden_status`, `bitwarden_whoami`), folders, organization collections, item search, and item metadata (`id`, `name`, `type`, `folderId`, `organizationId`, `collectionIds`, `username`, `uris`, custom field names/types, presence flags, and dates). Passwords, TOTP seeds, notes, cards, identities, SSH keys, password history, and custom field values are stripped before returning.
- **Write (blind secret broker, always approved):** `bitwarden_sync`, `bitwarden_inject_env` (writes mapped fields into `.env` files at `0o600` with typed `confirm: "inject:<basename>"`, returning only path and written key names), `bitwarden_create_login`, and `bitwarden_rotate_password` (generates 20–128 char passwords in Node with typed `confirm: "rotate:<id>"`, never returning plaintext secrets).
- **Guards:** `providers.bitwarden.scope.allowedRoots` fences `.env` targets, and `beforeShell` denies secret-printing `bw` commands (`bw get password|totp|notes|exposed|exposure|item|attachment`, `bw list items`, `bw export`, `bw unlock --raw`, `bw serve`, `--session`). See `bitwarden-setup` and `bitwarden-vault-ops`.

### YARBA, REA, Inhouse, and Zenodo (`ops-yarba`, `ops-rea`, `ops-inhouse`, `ops-zenodo`)

- **`ops-yarba`:** reads published [YARBA](https://yarba.app) portfolios (`yarba_status`, `yarba_portfolio`) using `YARBA_PORTFOLIO_TOKEN` (`X-Portfolio-Site-Token`).
- **`ops-rea`:** pins the upstream [REA](https://github.com/morluto/rea) (`rea-agents`) MCP in `plugins/ops-rea/mcp.json`.
- **`ops-inhouse`:** creates and queries [Inhouse](https://www.inhouse.ai) threads, uploads evidence (`<= 25 MB`), posts thread replies, polls thread completion, reads/paginates messages, document library, and document text (`offset`/`limit`), and saves documents to disk (`inhouse_document_save`) using the live token in `~/.ops/inhouse.token` or `INHOUSE_ACCESS_TOKEN` (`ops inhouse login`, `ops inhouse status`, immediate effect with no restart; see `inhouse-setup`).
- **`ops-zenodo`:** reads and publishes [Zenodo](https://zenodo.org) depositions (`zenodo_status`, `zenodo_deposition_list`, `zenodo_deposition_get`, `zenodo_deposition_create`, `zenodo_deposition_update`, `zenodo_file_upload`, `zenodo_deposition_publish`, `zenodo_deposition_newversion`) against production (`ZENODO_TOKEN`) or sandbox (`ZENODO_SANDBOX_TOKEN || ZENODO_TOKEN`) with serialized 1,500 ms inter-request spacing, `429`/`502`/`503`/`504` backoff, immediate zero-retry fail-fast on WAF HTML `403` blocks, `providers.zenodo.scope.allowedRoots` upload fencing (`<= 50 MB`), and `beforeShell` steering (`zenodo-use-mcp`; see `zenodo-archival`).

## Automatic code review

Install any combination of `ops-security`, `ops-performance`, `ops-standards`, and `ops-docs` to review every turn that edits code or docs:

| Lens | Plugin | Reviews | Static hints on added lines |
|---|---|---|---|
| Security | `ops-security` | code and infrastructure files | string-built SQL or shell commands, `eval`, raw HTML sinks, hardcoded secrets, disabled TLS, weak crypto, unsafe deserialization, CORS `*`, workflow script injection, permissive containers |
| Performance | `ops-performance` | code (excludes tests) | queries or `await` inside loops, `forEach(async`, sync I/O, `SELECT *`, unbounded queries, nested scans, JSON clones |
| Standards | `ops-standards` | code, infrastructure, and docs (excludes changelogs) | history narration, commented-out code, `legacy`/`V1`/`@deprecated` duplicates, TODO markers, unreasoned suppressions, debug leftovers, personal paths |
| Docs | `ops-docs` | code, infrastructure, and docs (excludes tests and changelogs) | stale identifier references, broken relative links, missing backticked repo paths |

1. **Track edits:** `afterFileEdit` hooks record changed files and static hints into a shared per-conversation log in `~/.ops/review/` (pruned after 7 days).
2. **Request review:** `stop` hooks emit a single combined review prompt naming changed files and attached hints (`security-review`, `performance-review`, `standards-review`, `docs-review`). Changes of 8+ files delegate to read-only reviewer subagents.
3. **Prevent loops:** review edits do not re-trigger another round (`maxRounds: 1` by default). Always-on rules (`secure-by-default`, `performance-aware`, `clean-code`, `docs-current`) keep code aligned from the start. Turn reviews off with `review.enabled: false`, `review.lenses.<lens>: false`, or `OPS_REVIEW=off`.

## Suite control

`ops-control` manages suite state and feedback intake through `ops-control-read` and `ops-control-write` (10 tools: 6 read, 4 write):

| Tool | Tier | What it does |
|---|---|---|
| `control_status` | read | Suite checkout and branch, active host harness and compiled bundles, read hub status, plugin versions and enabled state, review settings, and privileged flags |
| `control_audit` | read | Newest-first redacted audit records filtered by days, source, decision, and text |
| `control_reviews` | read | Per-conversation changed files, static hints, and review requests |
| `control_review_set` | write | Toggle reviews or lenses, `maxRounds`, `minChangedLines`, `maxFiles` |
| `control_plugin_set` | write | Enable or disable plugins (`suite.disabledPlugins`); recompile harness bundles or reload session to apply |
| `control_profile_get` | read | User expertise level, role, and standing preferences |
| `control_profile_set` | write | Save expertise level, role, and preferences to `~/.ops/profile.json` |
| `control_report` | read | Submit a redacted, home-path-scrubbed feedback report (`~/.ops/feedback/reports.json`, SHA-256 fingerprint dedup) with live diagnostics and self-service `driftHints` |
| `control_reports` | read | List local feedback reports filtered by `status`, `type`, `component`, and `limit` with an untrusted-data notice |
| `control_report_update` | write | Update report `status`, `disposition`, linked GitHub issue/PR URLs, `fixCommit`, and `resolutionNote` |

`ops-control` edits only `review` and `suite` in `~/.ops/config.json`, `~/.ops/profile.json`, and `~/.ops/feedback/reports.json`. Guardrail overrides, `allowPrivileged`, credentials, scopes, and third-party MCP policies stay user-managed. Project agents call `control_report` once when hitting suite bugs, gaps, MCP outages, or guardrail issues; the `suite-maintainer` agent (`suite-maintainer` skill) verifies claims against code, audit logs, and tests, files clean `mujakayadan/tickit` GitHub issues, lands PRs to `dev`, and updates report triage state.

## User profile, memory, filesystem, and research

- **Profile (`~/.ops/profile.json`):** `ops-core`'s `sessionStart` hook injects your expertise level (`senior-engineer`, `engineer`, `technical`, `non-technical`), role, and up to 20 short preferences into each new conversation.
- **Memory (`ops-memory`):** maintains a scoped knowledge graph (`global`, `user`, `project:<owner>/<repo>`) in `~/.ops/memory/graph.json` (`OPS_MEMORY_FILE`) via `memory_status`, `memory_search`, `memory_open`, `memory_remember`, and `memory_forget`. `sessionStart` injects a user-scope digest, and `stop` prompts optional fact harvesting (`memory.harvest.enabled: false` or `OPS_MEMORY_HARVEST=off` disables it).
- **Filesystem index (`ops-fs`):** maintains a read-only local SQLite + FTS5 tree index in `~/.ops/fs/index.sqlite` (`fs_status`, `fs_roots`, `fs_label`, `fs_scan`, `fs_enrich`, `fs_search`, `fs_tree`) with three-state directory labels (`root`, `project`, `skip`/`noise`).
- **Open-source vetting (`ops-oss`):** evaluates packages and repos via [deps.dev](https://deps.dev), [OSV](https://osv.dev), and [OpenSSF Scorecard](https://scorecard.dev) (`oss_package`, `oss_project`).
- **Literature (`ops-research`):** searches [OpenAlex](https://openalex.org), [arXiv](https://arxiv.org), and [Semantic Scholar](https://www.semanticscholar.org) (`research_search`, `research_paper`, `research_related`, `research_save` for verified BibTeX).
- **Model routing (`ops-models`):** inspects available model plans (`models_account`) and recommends model/effort tiers (`models_route`) with safe defaults across harnesses.

## Authoring (Mermaid and LaTeX)

Both plugins render locally and write preview PNGs to a temp folder so the agent can inspect layout visually:

| | `ops-mermaid` | `ops-latex` |
|---|---|---|
| Use for | flowcharts, sequence, state, class, ER, Gantt, git graphs, mind maps | documents, papers, equations, and complex TikZ/PGFPlots figures |
| Read (auto-allowed) | `mermaid_status`, `mermaid_preview` (inline, `.mmd`, or Markdown fenced blocks) | `latex_status`, `latex_preview` (`.tex` or TikZ snippet) |
| Write (approved) | `mermaid_render` to `.svg`, `.png`, or `.pdf` | `latex_render` to `.pdf`, `.svg`, or `.png` |
| Needs (`ops setup`) | `mermaid-cli` plus Chrome, Chromium, or Edge | MiKTeX or TeX Live (`pdftocairo` or `dvisvgm` with `--optional`) |

The shared `diagram-routing` rule routes cloud/infrastructure topology views to `ops-architecture` and picks between Mermaid and LaTeX/TikZ by diagram complexity. Compiles disable shell escape, enforce `openout_any=p`, and respect `providers.<p>.scope.allowedRoots`.

## Architecture and delivery plans

`ops-architecture` (`architecture-blueprint` skill) creates or updates `ARCHITECTURE.md`, `docs/adr/NNNN-*.md`, `docs/runbook.md`, `docs/architecture/*.diagram.json` (+ rendered PNG/SVG via Python `diagrams` + Graphviz), and `TODO.md`.

| Tool | Tier | What it does |
|---|---|---|
| `architecture_status` | read | Checks `uv` and Graphviz availability (`ops setup ops-architecture`) |
| `architecture_icons` | read | Searches available cloud/service icon classes |
| `architecture_preview` | read | Validates a spec and renders a temporary preview PNG |
| `architecture_render` | write | Renders a spec to PNG or SVG alongside the JSON spec |
| `architecture_check` | read | Verifies all 19 sections, requirement traceability, task fields, acyclic dependencies, ADRs, rendered diagrams, and relative links |

Once approved, `github_issues_import` (`ops-github`) syncs milestones, epics, and `T-*` tasks into GitHub Issues labelled `plan`.

## Scaffolders

`copier.yml` and `templates/` form one unified [Copier](https://copier.readthedocs.io/) template across Python, TypeScript, and Java:

| Language | Profiles | Runtime | Toolchain |
|---|---|---|---|
| Python | `package` (typed src layout), `backend` (FastAPI, SQLModel, Alembic) | 3.13 | uv, Ruff, ty, pytest, prek, `uv_build` |
| TypeScript | `next` (Next.js App Router, Turbopack) | Node 24 | pnpm, Biome, TypeScript 7, Vitest + Testing Library, prek |
| Java | `simple` (main class), `backend` (Spring Boot, JDBC, Flyway, Postgres, Testcontainers), `library` (package tree) | 25 | Gradle wrapper (Kotlin DSL, version catalog, foojay toolchains), Spotless, Error Prone + NullAway (JSpecify), JUnit, prek |

Generated repositories include `AGENTS.md` (with synced engineering standards), agent rules/skills, optional Context7/GitHub MCP configs, GitHub Actions CI (`ci.yml`, `pr-policy.yml`, `release.yml`, optional `image.yml` and `api-compat.yml`), Dependabot, `.editorconfig`, `.gitattributes`, `.vscode/extensions.json`, and an initial `main` commit.

**From the agent:** `scaffold-project` interviews the user (including license, copyright holder, and GitHub visibility), runs `scaffold_create`, bootstraps GitOps via `gitops-workflow`, and hands off to `architecture-blueprint`.

**From a shell:**

```sh
uvx copier copy --trust https://github.com/mujakayadan/tickit.git ~/code/my-app
cd ~/code/my-app && uvx copier update --trust
```

Run `pnpm run templates:test` before pushing template changes to render every profile and execute each generated project's lint, typecheck, test, build, and `prek` checks.

## CLI and development reference

<details>
<summary>ops CLI, litemcp CLI, configuration keys, and development scripts</summary>

### `ops` commands

| Command | What it does |
|---|---|
| `ops status` | Checkout, branch, active host harness and compiled bundles, read hub status, plugin versions, and review settings |
| `ops setup [--optional] [--yes] [--dry-run] [plugin...]` | Installs missing provider CLIs (`pnpm` tools in `~/.ops/tools`; OS packages via `winget` or `brew`) |
| `ops doctor [--dir <compiled-dir>] [--json]` | Checks Node `>= 24`, `litemcp`, `OPS_MCP_TOKEN`, read hub `/health`, optional compiled bundle, config, and sign-in per tier |
| `ops serve [--background\|--stop\|--restart]` | Starts, checks, or stops `litemcp serve --config <suite> --token-env OPS_MCP_TOKEN --token-file ~/.ops/serve.token` |
| `ops worktree add\|list\|remove ...` | Manages linked worktrees under `$OPS_WORKTREE_ROOT` (or OS temp directory) |
| `ops wait pr\|vercel\|do\|event\|publish ...` | Event-driven waiters (`ops github pr-wait`, `ops vercel deploy-wait`, `ops do deploy-wait`, and local hub `/events` waiters) for one-shot background wakeup instead of polling timers |
| `ops reports [--status ...] [--type ...] [--component <name>] [--limit <n>] [--json]` | Lists local suite feedback reports from `~/.ops/feedback/reports.json` |
| `ops fs status\|refresh [--semantic] [--limit <n>]` | Inspects or incrementally refreshes the `ops-fs` SQLite index and logs runs to `~/.ops/fs/refresh.log` |
| `ops install [--to <harness>] [--out <dir>] [--no-user-env]` / `ops uninstall` | Sets up `~/.ops/`, `ops` launcher, `serve.token`, `OPS_MCP_TOKEN`, and compiles target harness bundles |

### `litemcp` commands

- `litemcp inspect <source-dir> [--json]`: inspect canonical `.litemcp/` manifests, MCP servers, hook events, rules, skills, and agents.
- `litemcp compile <source-dir> --to <harness> --out <dir> [--runtime reference|copy] [--bridge-self | --bridge-cmd <cmd>] [--multiplex] [--stdio-env-proxy] [--token-file <path>] [--registry] [--json]`: compile single plugins or suites to any of the 7 harnesses (or `canonical`).
- `litemcp serve --config <path> [--port <n>] [--token-env <ENV>] [--token-file <path>]`: mount `hub.entry` read handlers (`/mcp/<provider>`) plus stdio backends on `127.0.0.1:47821`.
- `litemcp doctor [--dir <compiled-plugins-dir>] [--probe-url <url>]... [--json]`: validate compiled manifests, `.litemcp-hooks.json` dispatchers, target scripts, token sources, and `/health`.
- `litemcp dispatch --manifest <path> [--event <event>] [--concurrency <n>]`: run multiplexed hooks in one process.
- `litemcp mcp-proxy --url <http-url> [--token-env <ENV>] [--token-file <path>]... [--autostart <cmd>] [--health-url <url>]`: stdio-to-HTTP MCP proxy with `0600` token file support and hub autostart.
- `litemcp hook --from <harness> --to <harness> [--event <event>] [--plugin-root <dir>] [--fail-closed] (-- <command...> | --cmd-b64 <b64>)`: single-hook stdin/stdout bridge.

### Development commands

```sh
pnpm install              # devDependencies (Biome, TypeScript 7, Vitest, prek)
pnpm exec prek install    # install git pre-commit and pre-push hooks
pnpm run sync             # sync packages/core -> plugins/*/lib/core and standards -> review rules
pnpm run format           # Biome format + safe fixes
pnpm run lint             # Biome check
pnpm run typecheck        # strict tsc
pnpm test                 # Vitest
pnpm run evals            # policy + contract evals
pnpm run ci               # Biome ci + tsc + sync checks + validate + Vitest + evals
pnpm run smoke            # live read-only calls against configured accounts
pnpm run evals:agent      # live agent scenarios
pnpm run new-plugin -- cloudflare wrangler "Cloudflare"
pnpm run templates:render # fast Copier template structure checks
pnpm run templates:test   # full Copier render + language toolchain verification
```

### Configuration reference (`~/.ops/config.json`)

See [config.example.json](config.example.json) for defaults.

| Key | Default | Purpose |
|---|---|---|
| `providers.<p>.credentials.{read,write}.{env,args}` | `{}` / `[]` | Per-tier CLI identity (`--profile`, `--context`, `GH_CONFIG_DIR`, `--global-config`) |
| `providers.<p>.allowPrivileged` | `false` | Register and permit privileged tools (`OPS_ALLOW_PRIVILEGED=1` for break-glass) |
| `providers.github.scope.owners` | `[]` | Allowed repository owners |
| `providers.vercel.scope.teamId` / `allowedTeams` | `null` / `[]` | Team scoping for Vercel API calls |
| `providers.aws.scope.allowedAccounts` / `allowedRegions`, `defaultRegion` | `[]` | Account and region allowlists |
| `providers.digitalocean.scope.protectedTags` | `["production"]` | Tags protected from privileged actions |
| `providers.scaffold.source` / `ref` | repo GitHub URL / latest tag | Copier template source and ref |
| `providers.scaffold.scope.allowedRoots` | `[]` (anywhere) | Allowed parent folders for new projects |
| `providers.msgraph.scope.allowedRecipientDomains` / `account` / `timeZone` | `[]` / `null` / `null` | Allowed mail/calendar domains, preferred connection, and default time zone |
| `providers.google.scope.allowedRecipientDomains` / `account` / `timeZone` | `[]` / `null` / `null` | Allowed Gmail/Drive/Calendar domains, default account, and time zone |
| `providers.bitwarden.scope.allowedRoots` | `[]` (anywhere) | Allowed target directories for `bitwarden_inject_env` `.env` writes |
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

</details>

## License

MIT, see [LICENSE](LICENSE). Projects generated by `ops-scaffold` pick their own license (`MIT`, `Apache-2.0`, or `none` for proprietary).

---

<p align="center">
  <strong>If <code>tickit</code> helped make your AI coding agents safer and more capable, please give it a star!</strong><br/>
  It helps other engineers discover the toolkit and supports ongoing development.
</p>
