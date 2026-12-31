# Tickit plugins

[Tickit](../README.md) · [Setup](setup.md) · [Plugins](plugins.md) · [Safety](safety.md) · [CLI and configuration](reference.md) · [Development](development.md)

[`.litemcp/suite.json`](../.litemcp/suite.json) declares the suite and its shared read-hub entrypoint ([`scripts/hub.ts`](../scripts/hub.ts)):

- **External providers:** `ops-github`, `ops-digitalocean`, `ops-vercel`, `ops-aws`, `ops-msgraph`, `ops-google`, `ops-bitwarden`, `ops-inhouse`, `ops-yarba`, `ops-zenodo`, and `ops-rea` (pinned `rea-agents` MCP bridge).
- **Scaffolding and architecture:** `ops-scaffold` generates Python, TypeScript, and Java projects from Copier templates ([Scaffolders](#scaffolders)); `ops-architecture` writes `ARCHITECTURE.md`, ADRs, `docs/runbook.md`, `TODO.md`, and cloud icon diagrams ([Architecture and delivery plans](#architecture-and-delivery-plans)).
- **Diagram and paper authoring:** `ops-mermaid` and `ops-latex` render Mermaid diagrams, LaTeX documents, and TikZ figures with local preview PNGs ([Authoring](#authoring-mermaid-and-latex)).
- **Guardrails and control plane:** `ops-core` enforces secret blocking, [safety guardrails](safety.md#safety-guardrails), third-party MCP policies, audit logging, and the operating-model rule; `ops-control` inspects suite status, audits, reviews, enabled plugins, user profiles, and feedback reports, and ships the `suite-maintainer` agent and workflow ([Suite control](#suite-control)).
- **Automatic code review:** `ops-security`, `ops-performance`, `ops-standards`, and `ops-docs` record edits and prompt targeted turn-end reviews ([Automatic code review](#automatic-code-review)).
- **Knowledge, research, and persona:** `ops-memory` keeps a scoped knowledge graph, `ops-persona` manages provider-agnostic voice cloning, audio-driven avatar rendering, multi-register linguistic writing-style profiles (with AI-contamination filtering), and FFmpeg demo compositing, `ops-fs` maintains a local SQLite + FTS5 filesystem tree index, `ops-oss` vets open-source packages and repos, and `ops-research` searches OpenAlex, arXiv, and Semantic Scholar.

## Sessions

Every supported harness keeps local sessions tied to the workspace folder opened on your machine. Keep each topic in its own folder under a dedicated code root rather than moving or renaming active workspace folders, and avoid opening a parent shelf folder as one mixed workspace. When two agents work in the same repository at the same time, isolate the second agent in a linked worktree (`ops worktree add`) rather than sharing a working tree. The `workspace-sessions` skill (`ops-core`) documents local vs. remote agent sessions across harnesses.

## Providers

### GitHub (`ops-github`)

`ops-github` drives GitHub repositories, pull requests, issues, discussions, projects, Actions runs, releases, and secrets through the GitHub CLI (`gh`) across 46 tools (17 read, 27 write, 2 privileged).
- **Read:** identity (`github_whoami`), repositories (`github_repo_list`, `github_repo_view`), pull requests and checks (`github_pr_list`, `github_pr_view`, `github_pr_checks`), issues, discussions, and projects (`github_issue_list`, `github_issue_view`, `github_discussion_list`, `github_discussion_view`, `github_project_list`), Actions runs and failed job logs (`github_run_list`, `github_run_failed_logs`), code search (`github_search_code`), deploy keys and releases (`github_deploy_key_list`, `github_release_list`), and read-only REST queries (`github_api_get`, supporting percent-encoded refs such as `%2F`, separate `query` parameters, and safe `jq` filtering while blocking credential endpoints and path traversal).
- **Write (always approved) and privileged:** PR lifecycle and GitOps merges (`github_pr_create` returning `{ url, repo, number, draft, watchCommand }`, `github_pr_edit` attaching `watchCommand` when marking ready triggers pending checks, `github_pr_comment`, `github_pr_close`, `github_pr_merge` returning `{ merged: false, pending: true, watchCommand }` when ready-for-review checks are still in flight and surfacing unmet branch ruleset/protection requirements on block, `github_pr_auto_merge`), issues, discussions, and boards (`github_issue_create`, `github_issues_import`, `github_issue_comment`, `github_discussion_create`, `github_discussion_comment`, `github_project_item_add`), Actions (`github_run_rerun`, `github_workflow_dispatch`), branches and releases (`github_branch_create`, `github_branch_delete`, `github_release_create`, `github_release_edit`), repository bootstrap, forking, and metadata (`github_repo_create`, `github_repo_fork`, `github_repo_bootstrap`, `github_repo_set_default_branch`, `github_repo_edit`, `github_repo_rename` with typed `confirm: "rename:<owner/repo>-><newName>"` including case-only renames, `github_repo_archive`), deploy keys (`github_deploy_key_add`), and blind Bitwarden secret provisioning (`github_secret_set_from_bitwarden` with typed `confirm: "secret:<owner/repo>:<secretName>"`, piping secret bytes in memory from `~/.ops/bitwarden.session` or `BW_SESSION` into `gh secret set` for `actions` or `dependabot`). Privileged `github_release_delete` and `github_repo_set_visibility` require `providers.github.allowPrivileged` and typed confirmation.
- **Guards:** `providers.github.scope.owners` fences allowed repository owners across tools (including decoded `github_api_get` paths, and the target `org` on `github_repo_fork` which is required when `scope.owners` is set so forks stay inside allowed owners while permitting external upstream `repo` sources), and `beforeShell` enforces one-way GitOps branch and merge rules. See `gitops-workflow` and `github-ci-triage`.

### DigitalOcean and Vercel (`ops-digitalocean`, `ops-vercel`)

- **`ops-digitalocean`:** calls DigitalOcean REST API v2 directly over Node `fetch()` (`DIGITALOCEAN_ACCESS_TOKEN`, `~/.ops/digitalocean.token`, or `doctl` `config.yaml`) across 24 tools (15 read, 5 write, 4 privileged). Read tools cover account, billing balance, droplets (including GPU droplets), sizes, regions, images, SSH keys, App Platform apps/deployments/logs (`digitalocean_app_list`, `digitalocean_app_get`, `digitalocean_app_deployments`, `digitalocean_app_logs` with case-insensitive `build`/`deploy`/`run`/`run_restarted` log phases), managed databases, DOKS clusters, and DNS records. Write tools cover droplet creation and snapshots, DNS record creation, App Platform redeploys (`digitalocean_app_redeploy`), and blind App Platform secret injection (`digitalocean_app_secret_set` with typed `confirm: "secret:<appId>:<component|app>"`, loading runtime/build `type: "SECRET"` values in memory from unlocked Bitwarden items or selected keys of a local `.env` file, preserving existing `EV[1:...]` ciphertexts during `PUT /v2/apps/{appId}`, verifying server-side `EV[...]` encryption, and returning `ops do deploy-wait <appId>`). Privileged droplet reboot/power-off/destroy and DNS record deletion require `providers.digitalocean.allowPrivileged`, typed confirmation, and `providers.digitalocean.scope.protectedTags` checks.
- **`ops-vercel`:** wraps the Vercel CLI (`vercel`) across 14 tools (10 read, 2 write, 2 privileged). Read tools cover identity (`vercel_whoami`), projects, deployments, build logs, environment variable names (`vercel_env_list`), domains, read-only REST queries (`vercel_api_get`, blocking secret/token/api-key endpoints), and AI Gateway eligibility preflight (`vercel_ai_gateway_preflight`, inspecting team billing plan and free-tier `403 customer_verification_required` / model-subset constraints, active AI Gateway key metadata without key material, budgets, routing/deny rules, per-model ZDR / Audited-ZDR / no-training provider endpoint coverage, and recent `4xx` gateway failures). Write tools cover preview redeploys (`vercel_redeploy_preview`) and blind AI Gateway API key creation (`vercel_ai_gateway_key_create` with typed `confirm: "ai-gateway-key:<name>"`, delivering newly minted keys straight into a `0o600` `.env` file and/or an unlocked Bitwarden login item without exposing key bytes; raw `vercel ai-gateway api-keys create` is denied in `beforeShell`). Privileged `vercel_promote` and `vercel_rollback` require `providers.vercel.allowPrivileged` and typed confirmation.

### Microsoft 365 (`ops-msgraph`)

`ops-msgraph` calls the Microsoft Graph REST API v1.0 directly over Node `fetch()` with OAuth2 v2 PKCE (`S256`) and rolling 90-day refresh tokens (`offline_access`) stored in `~/.ops/msgraph/connections.json` (`mode 0600`) across 35 tools (17 read, 18 write).
- **Read:** identity (`msgraph_whoami`, `msgraph_connection_list`), mail list/get/verification (`msgraph_mail_list`, `msgraph_mail_get`, `msgraph_mail_wait_verification`), mail folders (`msgraph_mail_folders` with optional `parentFolderId` for child subfolders and `includeHidden`), inbox rules (`msgraph_mail_rules_list` with `folderId` defaulting to `"inbox"`, returning sequence-sorted conditions, exceptions, actions, and `targetFolderIds`), people search, calendars, events (recurrences expanded), meeting-time suggestions, joined teams, channels, chats, and messages.
- **Write (always approved):** send, draft (`msgraph_mail_draft_create`, supporting standalone drafts and threaded reply drafts via `replyToId` and `replyAll` that preserve `conversationId`, `inReplyTo`, and quoted thread history; up to 10 attachments, 25 MB each, including inline `cid:` attachments via `isInline`/`contentId`; Graph upload sessions above 3 MB; `msgraph_mail_attach`; `msgraph_mail_draft_send`), reply, forward, move, and mark mail; non-destructive folder management (`msgraph_mail_folder_create` with optional `parentFolderId` and `isHidden`; `msgraph_mail_folder_move` to move/nest under `destinationId`, including `msgfolderroot`, and/or rename via `newDisplayName`); create, update, respond to, and cancel events; post Teams chat/channel messages and thread replies; `msgraph_connection_use` to switch active connections. Nothing hard-deletes.
- **Accounts:** `ops msgraph login` (or `node plugins/ops-msgraph/login-browser.ts`) per account (pure-Node PKCE browser flow by default or `--authType deviceCode` fallback; supports both personal MSA and work/school; Teams requires work/school) and `ops msgraph status` to check readiness. `msgraph_connection_use` or `providers.msgraph.account` selects the active account.
- **Guards:** `providers.msgraph.scope.allowedRecipientDomains` fences recipients (including threaded reply draft participants and extra recipients), `providers.msgraph.scope.allowedRoots` fences attachments (with `~/.ops` always blocked), `secret-file-read` blocks shell reads under `~/.ops/msgraph/`, and message/event bodies are treated as untrusted data. See `msgraph-setup` and `m365-assistant`.

### Google (`ops-google`)

`ops-google` acts on Gmail, Google Calendar, contacts (People), Meet, and Drive via [gog](https://gogcli.sh/) (`gog`, resolved across `PATH` and standard package-manager locations) across 42 tools (20 read, 20 write, 2 privileged). Optional YouTube releases use a dedicated pure-Node OAuth 2.0 desktop loopback PKCE flow (`ops google youtube-login`, least-privilege YouTube scopes only, caching the Desktop OAuth client in `~/.ops/google/youtube/client.json` and tokens in `~/.ops/google/youtube/credentials.json` at mode `0600`) and the YouTube Data API v3.
- **Read:** identity (`google_whoami`, falling back across stored `gog` accounts on `invalid_grant` and surfacing standalone `youtubeConnected` readiness) and auth list (`google_auth_list`), Gmail search/get/verification/labels, contacts search, calendars, events, free/busy, Meet space get/history/participants, Drive list/search/get/tree.
- **Write (always approved):** send, draft, reply, forward, trash, archive, and mark mail; create, update, respond to, and delete events; create/update/end Meet spaces; create Drive folders, share, and trash files.
- **Accounts:** `gog auth credentials`, then `ops google login you@example.com` (add `--with-youtube` to also authorize YouTube OAuth in one flow, or run `ops google youtube-login` standalone) and `ops google status` to inspect Workspace + YouTube readiness. `providers.google.account` or the `account` parameter selects a mailbox.
- **Guards:** `providers.google.scope.allowedRecipientDomains` fences Gmail, invitations, and Drive shares, and `secret-file-read` asks before reading `~/.ops/google/`. See `google-setup` and `google-assistant`.
- **YouTube:** `google_youtube_channel` identifies the authorized channel (or looks up public channels by `UC...` ID or `@handle`). `google_youtube_upload` stages a private MP4, `google_youtube_caption` attaches a timed SRT per language, and `google_youtube_thumbnail` uploads a custom PNG/JPEG thumbnail (`<= 2 MB`). `google_youtube_status` checks processing and caption readiness (with optional `waitForProcessing` polling). The privileged `google_youtube_publish` and `google_youtube_delete` (`confirm: "delete-youtube:<videoId>"`) require separate typed approval. `providers.google.scope.allowedRoots` limits upload paths (and `~/.ops` is always blocked).

### Bitwarden (`ops-bitwarden`)

`ops-bitwarden` interacts with Bitwarden vaults through the [Bitwarden CLI](https://bitwarden.com/help/cli/) (`bw`) using `~/.ops/bitwarden.session` (`ops bitwarden unlock`, mode `0600`, hot-reloaded on every call) or `BW_SESSION` from `process.env`.
- **Read (metadata only):** vault status (`bitwarden_status`, `bitwarden_whoami`), folders, organization collections, item search, and item metadata (`id`, `name`, `type`, `folderId`, `organizationId`, `collectionIds`, `username`, `uris`, custom field names/types, presence flags, and dates). Passwords, TOTP seeds, notes, cards, identities, SSH keys, password history, and custom field values are stripped before returning.
- **Write (blind secret broker, always approved):** `bitwarden_sync`, `bitwarden_inject_env` (writes mapped fields into `.env` files at `0o600` with typed `confirm: "inject:<basename>"`, returning only path and written key names), `bitwarden_create_login`, and `bitwarden_rotate_password` (generates 20–128 char passwords in Node with typed `confirm: "rotate:<id>"`, never returning plaintext secrets). Repository Actions/Dependabot secrets, DigitalOcean App Platform component secrets, and Vercel AI Gateway API keys also integrate blindly with unlocked Bitwarden vaults via `github_secret_set_from_bitwarden`, `digitalocean_app_secret_set`, and `vercel_ai_gateway_key_create`.
- **Guards:** `providers.bitwarden.scope.allowedRoots` fences `.env` targets, and `beforeShell` denies secret-printing `bw` commands (`bw get password|totp|notes|exposed|exposure|item|attachment`, `bw list items`, `bw export`, `bw unlock --raw`, `bw serve`, `--session`). See `bitwarden-setup` and `bitwarden-vault-ops`.

### YARBA, REA, Inhouse, and Zenodo (`ops-yarba`, `ops-rea`, `ops-inhouse`, `ops-zenodo`)

- **`ops-yarba`:** connects to [YARBA](https://yarba.app)'s Streamable HTTP MCP server (`https://api.yarba.app/mcp`, JSON-RPC 2.0) using a Bearer YARBA Agent Token from `YARBA_AGENT_TOKEN`, `~/.ops/yarba.token`, or `~/.ops/yarba.env` (`mode 0600`, hot-reloaded on every call) across 13 tools (7 read, 6 write). Read tools (`yarba_status` with authenticated write-scope preflight surfacing `scopes`, `portfolioWriteReady`, `missingScopes`, and token-scope `remediation`, `yarba_portfolio` with dynamic sections, `section`/`sections` filters, `offset`/`maxSections` pagination, `summaryOnly`, and automatic valid-JSON bounding `< 55,000` chars with `remainingSections` and `nextCallHint`, `yarba_resume_templates`, `yarba_resume_list`, `yarba_resume_get`, `yarba_resume_pdf`, `yarba_application_list`) run on `ops-yarba-read`; approved write tools (`yarba_portfolio_update` with atomic partial section/entry/bullet patches, `yarba_resume_create`, `yarba_resume_regenerate` with optional `generatePdf`, `verifyPdf` `%PDF-` check, `fitPages`, and `idempotencyKey`, `yarba_resume_fit_pages`, `yarba_cover_letter_create`, `yarba_resume_pdf_save` with `%PDF-` validation and `providers.yarba.scope.allowedRoots` fencing) run on `ops-yarba-write`. See `yarba-portfolio`.
- **`ops-rea`:** pins the upstream [REA](https://github.com/morluto/rea) (`rea-agents`) MCP in `plugins/ops-rea/mcp.json`.
- **`ops-inhouse`:** creates and queries [Inhouse](https://www.inhouse.ai) threads, uploads evidence (`<= 25 MB`), posts thread replies, polls thread completion, reads/paginates messages, document library, and document text (`offset`/`limit`), and saves documents to disk (`inhouse_document_save`) using the live token in `~/.ops/inhouse.token` or `INHOUSE_ACCESS_TOKEN` (`ops inhouse login`, `ops inhouse status`, immediate effect with no restart; see `inhouse-setup`).
- **`ops-zenodo`:** reads and publishes [Zenodo](https://zenodo.org) depositions (`zenodo_status`, `zenodo_deposition_list`, `zenodo_deposition_get`, `zenodo_deposition_create`, `zenodo_deposition_update`, `zenodo_file_upload`, `zenodo_deposition_publish`, `zenodo_deposition_newversion`) against production (`ZENODO_TOKEN`) or sandbox (`ZENODO_SANDBOX_TOKEN || ZENODO_TOKEN`) with serialized 1,500 ms inter-request spacing, `429`/`502`/`503`/`504` backoff, immediate zero-retry fail-fast on WAF HTML `403` blocks, `providers.zenodo.scope.allowedRoots` upload fencing (`<= 50 MB`), and `beforeShell` steering (`zenodo-use-mcp`; see `zenodo-archival`).
- **`ops-mesh`:** cross-session and cross-repository agent-to-agent handoffs (`mesh_status`, `mesh_handoff_inbox`, `mesh_handoff_get`, `mesh_handoff_send`, `mesh_handoff_reply`, `mesh_handoff_cancel`). Spawns live Antigravity peer conversations via `ConversationService` (in-process or through `ops mesh dispatch <id>` from the shell when running on the shared hub), falls back to the durable `~/.ops/mesh/handoffs.json` inbox + `sessionStart` digest + local `litemcp` EventBus (`mesh.handoff.<target>` / `mesh.reply.<id>`), and returns `ops mesh dispatch <id> && ops wait event --topic mesh.reply.<id>` (or `ops wait event --topic mesh.reply.<id>`) for event-driven wakeups.

## Automatic code review

Install any combination of `ops-security`, `ops-performance`, `ops-standards`, and `ops-docs` to review every turn that edits code or docs:

| Lens | Plugin | Reviews | Static hints on added lines |
|---|---|---|---|
| Security | `ops-security` | code and infrastructure files | string-built SQL or shell commands, `eval`, raw HTML sinks, hardcoded secrets, disabled TLS, weak crypto, unsafe deserialization, CORS `*`, workflow script injection, permissive containers |
| Performance | `ops-performance` | code (excludes tests) | queries or `await` inside loops, `forEach(async`, sync I/O, `SELECT *`, unbounded queries, nested scans, JSON clones |
| Standards | `ops-standards` | code, infrastructure, and docs (excludes changelogs) | simplicity, including multi-version runtime/OS matrices and repeated static checks in CI, history narration, commented-out code, `legacy`/`V1`/`@deprecated` duplicates, TODO markers, unreasoned suppressions, debug leftovers, personal paths |
| Docs | `ops-docs` | code, infrastructure, and docs (excludes tests and changelogs) | stale identifier references, broken relative links, missing backticked repo paths |

1. **Track edits:** `afterFileEdit` hooks record changed files and static hints into a shared per-conversation log in `~/.ops/review/` (pruned after 7 days).
2. **Request review:** `stop` hooks emit a single combined review prompt naming changed files and attached hints (`security-review`, `performance-review`, `standards-review`, `docs-review`). Changes of 8+ files delegate to read-only reviewer subagents.
3. **Prevent loops:** review edits do not re-trigger another round (`maxRounds: 1` by default). Always-on rules (`secure-by-default`, `performance-aware`, `clean-code`, `docs-current`) keep code aligned from the start. Turn reviews off with `review.enabled: false`, `review.lenses.<lens>: false`, or `OPS_REVIEW=off`.

## Suite control

`ops-control` manages suite state and feedback intake through `ops-control-read` and `ops-control-write` (11 tools: 6 read, 5 write):

| Tool | Tier | What it does |
|---|---|---|
| `control_status` | read | Suite checkout and branch, active host harness and compiled bundles, read hub status, plugin versions and enabled state, review settings, and privileged flags |
| `control_audit` | read | Newest-first redacted audit records filtered by days, source, decision, and text |
| `control_reviews` | read | Per-conversation changed files, static hints, and review requests |
| `control_review_set` | write | Toggle reviews or lenses, `maxRounds`, `minChangedLines`, `maxFiles` |
| `control_plugin_set` | write | Enable or disable plugins (`suite.disabledPlugins`); recompile harness bundles or reload session to apply |
| `control_privileged_set` | write | Enable or disable `privileged` tools for a provider or `"all"` (with typed `confirm: "privileged:<provider>:<enable\|disable>"` and optional `protectedTags`) |
| `control_profile_get` | read | User expertise level, role, and standing preferences |
| `control_profile_set` | write | Save expertise level, role, and preferences to `~/.ops/profile.json` |
| `control_report` | read | Submit a redacted, home-path-scrubbed feedback report (`~/.ops/feedback/reports.json`, SHA-256 fingerprint dedup), publish `control.report.submitted` to the local hub EventBus, and return live diagnostics + self-service `driftHints` |
| `control_reports` | read | List or fetch local feedback reports by `id`/`ids` or filtered by `status`, `type`, `component`, `includeDiagnostics`, `offset`, and `limit` with bounded (`< 55,000`-char) valid JSON pagination (`hasMore`, `nextOffset`) and an untrusted-data notice |
| `control_report_update` | write | Update report `status`, `disposition`, linked GitHub issue/PR URLs, `fixCommit`, and `resolutionNote` (publishing `control.report.updated` on the local EventBus) |

`ops-control` edits `review`, `suite`, and `providers.<id>.allowPrivileged` / `scope.protectedTags` (via typed-confirm `control_privileged_set`) in `~/.ops/config.json`, plus `~/.ops/profile.json` and `~/.ops/feedback/reports.json`. Guardrail overrides, credentials, non-tag scopes, and third-party MCP policies stay user-managed. Project agents call `control_report` once when hitting suite bugs, gaps, MCP outages, or guardrail issues (passing optional `harness`, `workspace`, and `model` metadata); the `suite-maintainer` agent (`suite-maintainer` skill) verifies claims against code, audit logs, and tests, files clean `mujakayadan/tickit` GitHub issues, lands PRs to `dev`, and updates report triage state.

## User profile, memory, filesystem, and research

- **Profile (`~/.ops/profile.json`):** `ops-core`'s `sessionStart` hook injects your expertise level (`senior-engineer`, `engineer`, `technical`, `non-technical`), role, and up to 20 short preferences into each new conversation.
- **Memory (`ops-memory`):** maintains a scoped knowledge graph (`global`, `user`, `project:<owner>/<repo>`) in `~/.ops/memory/graph.json` (`OPS_MEMORY_FILE`) via `memory_status`, `memory_search`, `memory_open`, `memory_remember`, and `memory_forget`. `sessionStart` injects a user-scope digest, and `stop` prompts optional fact harvesting (`memory.harvest.enabled: false` or `OPS_MEMORY_HARVEST=off` disables it).
- **Persona (`ops-persona`):** keeps local biometric profile bindings, multi-register linguistic style profiles (`styles/<profile>.json` at `0o600`), render job records, and SHA-256 content-addressed media caches in `~/.ops/persona/` (`OPS_PERSONA_DIR`), resolving provider credentials across read and write tiers from `process.env`, `~/.ops/persona.env` (`mode 0600`, hot-reloaded), or Windows `HKCU\Environment`. Read tools (`persona_status`, `persona_profile_list`, `persona_profile_get`, `persona_style_get`, `persona_style_check`, `persona_check_sample`, `persona_job_status`, `persona_job_wait`) inspect readiness, return token-budgeted author voice cards per register (`general`, `chat`, `email`, `technical-review`, `academic-essay`, `spoken-narration`), lint outbound drafts for stylometric drift or AI clichés (and screen candidate historical texts for AI contamination via `authenticityOnly`), verify calibration recordings via FFmpeg `volumedetect`, and poll renders; write tools (`persona_profile_set`, `persona_style_enroll` with two-pass AI-contamination filtering, quoted-reply/code stripping, and secret/PII redaction, `persona_style_set`, `persona_enroll_voice` with automatic 192 kbps mono MP3 extraction from video files, `persona_enroll_avatar` with automatic H.264 compression for > 45 MB videos, `persona_speak`, `persona_render_avatar`, `persona_compose`) require explicit consent for enrollment and route through pluggable adapters (`elevenlabs`, `heygen`, `tavus`, `local-http`) plus FFmpeg compositing. The `persona-voice` rule steers agents writing on the user's behalf across email, GitHub, YARBA, and narration tools to condition on `persona_style_get` and verify drafts with `persona_style_check`, keeping epistemic facts in `ops-memory` separate from authorial voice in `ops-persona`. The presenter profile stores creative direction and optional intro and outro paths. `persona_compose` supports embedded chapters, word-aligned SRT, timed focus rectangles, muted animation and reaction clips, sound accents, and two-pass loudness normalization. Local cards and scenes support automatic NVENC or CPU encoding. Use `persona_motion_card` for animated text and accents, `persona_caption_source` to read SRT cues and `persona_caption_tracks` to export aligned translations. Local PiP segmentation uses the optional Python environment described in `persona-setup`. `persona_profile_delete` is privileged (`confirm: "delete-persona:<name>"`). See `persona-setup` and `persona-demo`.
- **Filesystem index (`ops-fs`):** maintains a read-only local SQLite + FTS5 tree index in `~/.ops/fs/index.sqlite` (`fs_status`, `fs_roots`, `fs_label`, `fs_scan`, `fs_enrich`, `fs_search`, `fs_tree` with live shallow drift refresh and bounded `offset` pagination) with three-state directory labels (`root`, `project`, `skip`/`noise`).
- **Open-source vetting (`ops-oss`):** evaluates packages and repos via [deps.dev](https://deps.dev), [OSV](https://osv.dev), and [OpenSSF Scorecard](https://scorecard.dev) (`oss_package`, `oss_project`).
- **Literature (`ops-research`):** searches [OpenAlex](https://openalex.org), [arXiv](https://arxiv.org), and [Semantic Scholar](https://www.semanticscholar.org) (`research_search`, `research_paper`, `research_related`, `research_save` for verified BibTeX) with bounded shared response caching and automatic unauthenticated Semantic Scholar pacing/cooldown backoff (`SEMANTIC_SCHOLAR_API_KEY` optional for higher quota). The `portfolio-marketing` skill turns public projects and papers into LinkedIn drafts, YouTube scripts and a weekly plan. For morning reviews it keeps the index, plans and drafts under `$OPS_HOME/portfolio-marketing` (default `~/.ops/portfolio-marketing`). Configure the schedule in your harness.

## Authoring (Mermaid and LaTeX)

Both plugins render locally and write preview PNGs to a temp folder so the agent can inspect layout visually:

| | `ops-mermaid` | `ops-latex` |
|---|---|---|
| Use for | flowcharts, sequence, state, class, ER, Gantt, git graphs, mind maps | documents, papers, equations, and complex TikZ/PGFPlots figures |
| Read (auto-allowed) | `mermaid_status`, `mermaid_preview` (inline, `.mmd`, or Markdown fenced blocks) | `latex_status` (optional `packages` `.sty` probe), `latex_preview` (`.tex` or TikZ snippet) |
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
| Python | `package` (typed src layout), `backend` (FastAPI, SQLModel, Alembic) | 3.14 | uv, Ruff, ty, pytest, prek, `uv_build` |
| TypeScript | `next` (Next.js App Router, Turbopack), `library` (Node library & CLI, `erasableSyntaxOnly`) | Node 24 | pnpm, Biome, TypeScript 7, Vitest + Testing Library, prek |
| Java | `simple` (main class), `backend` (Spring Boot, JDBC, Flyway, Postgres, Testcontainers), `library` (package tree) | 25 | Gradle wrapper (Kotlin DSL, version catalog, foojay toolchains), Spotless, Error Prone + NullAway (JSpecify), JUnit, prek |

Generated repositories include `AGENTS.md` (with synced engineering standards), agent rules/skills, optional Context7/GitHub MCP configs, GitHub Actions CI (`ci.yml`, `pr-policy.yml`, `release.yml`, optional `image.yml` and `api-compat.yml`), Dependabot, `.editorconfig`, `.gitattributes`, `.vscode/extensions.json`, and an initial `main` commit.

**From the agent:** `scaffold-project` interviews the user (including license, copyright holder, and GitHub visibility), runs `scaffold_create`, bootstraps GitOps via `gitops-workflow`, and hands off to `architecture-blueprint`.

**From a shell:**

```sh
uvx copier copy --trust https://github.com/mujakayadan/tickit.git ~/code/my-app
cd ~/code/my-app && uvx copier update --trust
```

Run `pnpm run templates:test` before pushing template changes to render every profile and execute each generated project's lint, typecheck, test, build, and `prek` checks.
