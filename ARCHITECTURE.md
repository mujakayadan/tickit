# tickit architecture

![tickit - Agentic toolkit](docs/assets/tickit-logo.svg)

`tickit` (from *Agentic toolkit*) is a canonical, least-privilege plugin toolkit and Copier template suite authored once in `.litemcp/` canonical format and compiled via `litemcp` to Cursor, Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, and Copilot. It ships 27 modular plugins—tiered `read`/`write`/`privileged` external provider integrations, fail-closed security and GitOps guardrails, automated code/doc/performance/security review gates, project scaffolders, Mermaid/LaTeX diagramming, enterprise architecture blueprinting, persistent workstation memory, and voice/avatar presenter workflows—with zero runtime npm dependencies.

| | |
| --- | --- |
| Owner | Repository maintainer (`mujakayadan`) |
| Repository | mujakayadan/tickit |
| Platform | Canonical `.litemcp/` source compiled by `litemcp` on Node.js `>= 24` (Windows, macOS, Linux) |
| Status | Accepted |

## 1. Context and scope

### In scope

- **Canonical 27-plugin toolkit (`.litemcp/suite.json` + `.litemcp/plugin.json`):**
  - 21 tiered provider plugins (`ops-architecture`, `ops-aws`, `ops-bitwarden`, `ops-control`, `ops-digitalocean`, `ops-fs`, `ops-github`, `ops-google`, `ops-inhouse`, `ops-latex`, `ops-memory`, `ops-mermaid`, `ops-models`, `ops-msgraph`, `ops-oss`, `ops-persona`, `ops-research`, `ops-scaffold`, `ops-vercel`, `ops-yarba`, `ops-zenodo`).
  - 1 external pinned MCP plugin (`ops-rea`).
  - 5 guardrail, reviewer, and investigator plugins (`ops-core`, `ops-docs`, `ops-performance`, `ops-security`, `ops-standards`).
- **Consolidated `litemcp serve` hub module (`hub.entry`):** In-process loopback Streamable HTTP routing mounting all 21 provider `read` tiers (`/mcp/<provider>`) on `127.0.0.1:47821`.
- **Canonical fail-closed hooks & turn-end reviewers:** `CanonicalHookInput` / `CanonicalHookResult` hooks compiled and multiplexed via `litemcp compile --multiplex`.
- **Integrated Copier project templates (`templates/`):** Python (`library`, `cli`, `backend`), TypeScript (`next`), and Java (`library`, `cli`, `backend`) profiles with built-in GitOps workflows and standards sync.

### Out of scope

- Hosting cloud SaaS control planes, centralized multi-tenant secret vaults, or shared remote MCP infrastructure.
- Bundling third-party runtime npm packages inside `src/` or `packages/core/` (zero runtime dependencies; `devDependencies` exact-pinned).
- Maintaining harness-specific source manifests, duplicate standalone HTTP servers, or single-editor session loaders.

### Constraints

- Strict Node.js `>= 24` native TypeScript execution (`erasableSyntaxOnly`, `noUncheckedIndexedAccess`, zero `any`, explicit `never` switch checks).
- Every provider `write` tool requires user approval with a human `summarize` line; `privileged` tools are hidden by default and require exact `confirm` match.
- Secrets, bearer tokens, personal paths, usernames, and tenant IDs are never stored in code, fixtures, compiled manifests, or logs.

### Success metrics

| Metric | Target | Measured by |
| --- | --- | --- |
| Canonical format compliance | 27 of 27 plugins pass `.litemcp/` validation + `litemcp inspect` | `scripts/validate.ts` and `litemcp inspect` |
| Shared read hub memory footprint | 1 shared HTTP process serving all 21 provider read tiers across all open harnesses | `litemcp doctor --probe-url` and process inspection |
| Security & contract verification | 100% pass across Biome, `tsc`, Vitest, policy/contract evals, and Copier templates | `pnpm run ci` and `pnpm run templates:test` |
| Cross-harness compile parity | Clean bundles emitted for all 7 harnesses with documented capability guarantees | Cross-harness `litemcp compile` verification in CI |

## 2. Requirements

### Functional

| ID | Requirement | Actor | Priority |
| --- | --- | --- | --- |
| FR-01 | Declare the entire 27-plugin suite in `.litemcp/suite.json` and per-plugin `.litemcp/plugin.json` manifests with canonical `${PLUGIN_ROOT}` and `${env:VAR}` placeholders | Developer | Must |
| FR-02 | Compile `tickit` cleanly to all 7 `litemcp` target harnesses (`cursor`, `antigravity`, `claude-code`, `codex`, `gemini-cli`, `opencode`, `copilot`) with documented CLI workflows | Developer | Must |
| FR-03 | Export an in-process hub handler module (`hub.entry`) exposing all 21 provider `read` tiers at `/mcp/<provider>` inside `litemcp serve` while keeping `write`/`privileged` tools on per-harness `stdio` | Coding Harness | Must |
| FR-04 | Author all guardrail (`ops-core`) and reviewer (`ops-security`, `ops-performance`, `ops-standards`, `ops-docs`) hooks against `CanonicalHookInput` / `CanonicalHookResult` and document exact hook vs. guided capabilities per harness | Coding Harness | Must |
| FR-05 | Rebrand repository, package metadata, Copier defaults (`copier.yml`, `DEFAULT_SOURCE`), `AGENTS.md`, templates, and `tickit-logo.svg` consistently under `mujakayadan/tickit` | Developer | Must |
| FR-06 | Scaffold and test Python, TypeScript, and Java projects via `ops-scaffold` and Copier templates with synchronized shared GitOps workflows and standards | Developer | Must |
| FR-07 | Synchronize `packages/core/` and shared rules into every plugin deterministically (`pnpm run sync`) with clean validation gates | Developer | Must |

### Non-functional

| ID | Quality | Requirement | Target | Measured by |
| --- | --- | --- | --- | --- |
| NFR-01 | Portability | Zero OS-specific user paths, drive letters, or Cursor-only dialect leakage in source plugins, docs, or tests | 0 violations on Linux and Windows CI | `verify (ubuntu-latest)` and `verify (windows-latest)` |
| NFR-02 | Security (Fail-closed) | Shell, MCP argument, and prompt secret checks deny violations immediately on supported hook harnesses (`cursor`, `antigravity`, `claude-code`, `gemini-cli`) | 100% policy/contract eval pass rate (`0` skipped) | `pnpm run evals` (`evals/run.ts policy contract`) |
| NFR-03 | Resource efficiency | All shared read endpoints run inside 1 `litemcp serve` process on `127.0.0.1:47821` regardless of concurrent open harnesses | `<= 1` read-hub process per workstation | `litemcp doctor` and runtime checks |
| NFR-04 | Least privilege | Read tools use read-tier credentials and block secret endpoints; writes prompt; privileged tools stay disabled unless opted in and require exact `confirm` strings | 100% catalog & scope test coverage | `test/providers.test.ts` and `test/core.test.ts` |
| NFR-05 | Build integrity | Zero runtime dependencies inside `src/` or `packages/core/`; all devDependencies exact-pinned | 0 runtime dependencies | `package.json` audit and `pnpm run check` |

## 3. Use cases

```mermaid
flowchart LR
  dev["Developer"]
  harness["Coding Harness (1 of 7)"]
  agent["AI Coding Agent"]
  subgraph system["tickit Ecosystem"]
    uc1(["UC-01 Compile suite for target harness"])
    uc2(["UC-02 Invoke read-tier tools via shared hub"])
    uc3(["UC-03 Run approved write or privileged mutation"])
    uc4(["UC-04 Enforce guardrails and turn-end reviews"])
    uc5(["UC-05 Scaffold new project with Copier templates"])
  end
  dev --- uc1
  harness --- uc1
  agent --- uc2
  agent --- uc3
  harness --- uc4
  dev -. approves .-> uc3
  agent --- uc5
```

| ID | Use case | Actor | Trigger | Main flow | Alternate flows | Realizes |
| --- | --- | --- | --- | --- | --- | --- |
| UC-01 | Compile suite for target harness | Developer | Runs `litemcp compile ~/code/tickit --to <harness> --out <dir>` | `litemcp` reads `.litemcp/suite.json`, compiles plugins/hooks/rules, writes target bundle | Runs `litemcp doctor` on failure to repair broken script/token references | FR-01, FR-02 |
| UC-02 | Invoke read-tier tools via shared hub | AI Coding Agent | Calls `github_pr_list`, `vercel_deployment_list`, `architecture_check`, etc. | Harness calls `127.0.0.1:47821/mcp/<provider>` directly or via `litemcp mcp-proxy`; shared `hub.entry` executes read CLI/API | Proxy auto-starts detached `litemcp serve` via `--autostart` when hub is down | FR-03, NFR-03 |
| UC-03 | Run approved write or privileged mutation | AI Coding Agent | Calls `github_pr_merge`, `aws_ecs_scale`, etc. | Hook gate emits `ask` with `summarize`; user approves; local `stdio` `run-mcp.ts` validates schema/scope and executes | Privileged tools deny unless opted in; bad `confirm` or out-of-scope target throws `ToolError` | FR-03, NFR-04 |
| UC-04 | Enforce guardrails and turn-end reviews | Coding Harness | Prompt, shell command, MCP call, or stop event | `litemcp dispatch` routes `CanonicalHookInput` to `ops-core` / provider guards / review hooks | Non-hook harnesses (`codex`, `opencode`, `copilot`) log compile warning and enforce server-side checks only | FR-04, NFR-02 |
| UC-05 | Scaffold new project with Copier templates | AI Coding Agent | User asks to scaffold a Python, TypeScript, or Java repo | `scaffold_create` renders template from `mujakayadan/tickit`, initializes GitOps `main`, links `TODO.md`/CI | Verification failure halts before publish | FR-05, FR-06 |

## 4. System context

```mermaid
flowchart LR
  dev["Developer<br/>[Person]"]
  tickit["tickit Canonical Suite<br/>[27 Plugins, Hub Module, Copier Templates]"]
  litemcp["litemcp Compiler & Runtime<br/>[CLI, dispatch, mcp-proxy, serve]"]
  harnesses["7 Coding Harnesses<br/>[Cursor, Antigravity, Claude, Codex, Gemini, OpenCode, Copilot]"]
  ext["External Cloud & SaaS APIs<br/>[GitHub, Vercel, AWS, DO, Google, M365, Git/Local]"]

  dev -->|"Compiles suite & approves mutations (CLI / IDE)"| harnesses
  dev -->|"Runs litemcp compile & CI checks"| litemcp
  litemcp -->|"Reads .litemcp/suite.json & templates"| tickit
  litemcp -->|"Writes harness-native bundles"| harnesses
  harnesses -->|"Executes canonical hooks & stdio/HTTP MCPs"| litemcp
  tickit -->|"Executes provider CLIs & HTTPS APIs"| ext
```

## 5. Containers

```mermaid
flowchart TB
  subgraph boundary["tickit + litemcp Local Architecture"]
    suite[("Canonical Suite (.litemcp/)<br/>[26 Plugins, JSON & Markdown]")]
    core["Shared Core & Guards<br/>[packages/core, ops-core]"]
    hubmod["In-Process Read Hub Module<br/>[hub.entry -> litemcp serve]"]
    writemcp["Per-Harness Stdio Write MCP<br/>[lib/core/run-mcp.ts --tier write]"]
    copier["Copier Templates<br/>[templates/python, typescript, java]"]
    opsdir[("Local State & Audit<br/>[~/.ops/config.json, token, audit, feedback]")]
  end

  core -->|"Vendored into every plugin"| hubmod
  core -->|"Vendored into every plugin"| writemcp
  suite -->|"Declares 20 read routes"| hubmod
  suite -->|"Declares stdio write servers"| writemcp
  hubmod -->|"Reads scoped config"| opsdir
  writemcp -->|"Appends redacted audit JSONL"| opsdir
  writemcp -->|"Renders scaffold projects"| copier
```

| Container | Responsibility | Technology | Interfaces | Source path |
| --- | --- | --- | --- | --- |
| Canonical Plugin Suite | 26 modular plugins (`.litemcp/plugin.json`, `mcp.json`, `hooks.json`, `rules/*.md`, `skills/`, `agents/`) | JSON, Markdown, Node `>= 24` TypeScript | Consumed by `litemcp inspect` / `compile` | `.litemcp/suite.json`, `plugins/` |
| Shared Core & Guardrails | Schema validator, CLI runner, redactor, scoped MCP factory, security/git/secret regex engine | Native Node ESM TypeScript (zero deps) | `CanonicalHookInput` / `CanonicalHookResult`, MCP stdio/HTTP handlers | `packages/core/`, `plugins/ops-core/` |
| In-Process Read Hub Module | Mounts all 20 provider `read` tiers for `litemcp serve` in one Node process | TypeScript module loaded by `litemcp serve` | Exports `Record<string, RpcHandler>` (`/mcp/<provider>`) | `scripts/hub.ts` |
| Per-Harness Write MCPs | Executes user-approved mutations and typed privileged actions behind harness `beforeMcp` hooks | Local `stdio` Node script | MCP JSON-RPC over stdin/stdout | `packages/core/run-mcp.ts`, `plugins/*/provider.ts` |
| Copier Templates | Generates typed Python, Next.js TypeScript, and Java repos matching GitOps standards | Copier Jinja templates + GitHub workflows | `scaffold_create`, `copier copy/update` | `copier.yml`, `templates/` |

## 6. Deployment

![tickit canonical plugin toolkit and multi-harness runtime topology](docs/architecture/runtime.png)

### Harness distribution & capability matrix

| Harness | Compile command (`--to`) | Hook & review enforcement | Read MCP transport |
| --- | --- | --- | --- |
| **Cursor** | `litemcp compile ~/code/tickit --to cursor --out ~/.cursor/plugins/local --bridge-self --multiplex` | Full (`ops-core` guards + `stop` reviewers) | Direct HTTP to `127.0.0.1:47821/mcp/<p>` (`${env:OPS_MCP_TOKEN}`) |
| **Antigravity** | `litemcp compile ~/code/tickit --to antigravity --out ~/.gemini/config/plugins --bridge-self --multiplex --stdio-env-proxy --token-file ~/.ops/serve.token` | Full (`ops-core` guards + `stop` reviewers) | `litemcp mcp-proxy --autostart` -> `127.0.0.1:47821/mcp/<p>` |
| **Claude Code** | `litemcp compile ~/code/tickit --to claude-code --out ~/.claude/plugins/tickit --bridge-self` | Full (`ops-core` guards + `stop` reviewers) | Loopback HTTP / `mcp-proxy` |
| **Gemini CLI** | `litemcp compile ~/code/tickit --to gemini-cli --out ~/.gemini/extensions/tickit --bridge-self` | Full (`BeforeTool` / `AfterTool` bridges) | Loopback HTTP / `mcp-proxy` |
| **Codex** | `litemcp compile ~/code/tickit --to codex --out ~/.codex/tickit` | Guided only (MCP + `AGENTS.md` + skills; no hooks) | Direct HTTP (`bearer_token_env_var`) + stdio writes |
| **OpenCode** | `litemcp compile ~/code/tickit --to opencode --out ~/.config/opencode/tickit` | Guided only (MCP + `AGENTS.md` + skills; no hooks) | Remote `{env:OPS_MCP_TOKEN}` + stdio writes |
| **Copilot** | `litemcp compile ~/code/tickit --to copilot --out ~/.github/tickit` | Guided only (MCP + instructions + skills; no hooks) | Loopback HTTP / stdio writes |

## 7. Runtime flows

### Hybrid MCP request & approval flow

```mermaid
sequenceDiagram
  autonumber
  actor U as Developer
  participant H as Active Harness
  participant D as litemcp dispatch (Hooks)
  participant P as Shared Read Hub (litemcp serve)
  participant W as Stdio Write Server (run-mcp.ts)
  participant C as Provider CLI / API

  H->>P: Call read tool (HTTP + Bearer or mcp-proxy)
  P->>C: Execute read-only query
  C-->>P: Filtered result (secrets redacted)
  P-->>H: Read tool response

  H->>D: beforeMcp (ops-<p>-write tool)
  D-->>H: Decision ask (summarize change)
  H->>U: Prompt approval (plus typed confirm if privileged)
  U-->>H: Approve
  H->>W: Stdio JSON-RPC call
  W->>W: Validate schema, scope allowlist & confirm
  W->>C: Execute argv command (no shell)
  C-->>W: Result
  W-->>H: Redacted response + ~/.ops/audit JSONL entry
```

### Canonical hook guardrail & review gate

```mermaid
sequenceDiagram
  autonumber
  participant H as Hook-Enabled Harness
  participant D as litemcp dispatch
  participant G as ops-core Guard (beforeShell / beforeMcp)
  participant R as Review Hooks (stop)

  H->>D: Shell command or MCP tool event
  D->>G: CanonicalHookInput JSON
  alt Secret match or forbidden command
    G-->>D: decision deny + reason
    D-->>H: Abort execution immediately (failClosed)
  else Allowed / Ask
    G-->>D: decision allow or ask
    D-->>H: Proceed
  end
  H->>D: Turn stop with changed files
  D->>R: Invoke security, performance, standards, docs hooks
  R-->>D: followupMessage (maxRounds bounded)
  D-->>H: Prompt targeted review fixes
```

## 8. Data

```mermaid
erDiagram
  SUITE_MANIFEST ||--|{ PLUGIN_MANIFEST : registers
  PLUGIN_MANIFEST ||--o{ PROVIDER_TOOL : exposes
  PLUGIN_MANIFEST ||--o{ HOOK_RULE : enforces
  OPS_CONFIG ||--o{ PROVIDER_SCOPE : constrains
  AUDIT_LOG }o--|| PROVIDER_TOOL : records

  SUITE_MANIFEST {
    string name
    string version
    string hubEntry
  }
  PLUGIN_MANIFEST {
    string name
    string version
    string tierModel
  }
  PROVIDER_TOOL {
    string name
    string tier
    string confirmHint
  }
  OPS_CONFIG {
    bool reviewEnabled
    string userProfile
  }
  AUDIT_LOG {
    string timestamp
    string tool
    string redactedArgs
  }
```

| Entity | Owner | Classification | Retention | Encryption | Key access patterns |
| --- | --- | --- | --- | --- | --- |
| `.litemcp/suite.json` & `.litemcp/plugin.json` | Suite repo | Public source metadata | Git history | None | Parsed by `litemcp inspect` and `compile` |
| `~/.ops/config.json` | `ops-control` / User | Internal workstation config | Persistent until edited | OS user file permissions | Read per MCP call and hook start |
| `~/.ops/serve.token` | `litemcp serve` / User | Confidential local secret | Until rotated | OS file ACL (`0600`) | Loaded in `process.env` / Bearer verify |
| `~/.ops/msgraph/connections.json` | `ops-msgraph` / User | Confidential OAuth2 tokens | Rolling 90-day refresh tokens until revoked | OS file ACL (`0600`), atomic rename write | Read/refreshed single-flight per Graph call |
| `~/.ops/audit/YYYY-MM-DD.jsonl` | Hooks & MCP servers | Internal redacted logs | Daily JSONL files | OS user file permissions | Queryable read-only via `control_audit` |
| `~/.ops/feedback/reports.json` | `ops-control` / User | Internal redacted feedback store | Bounded (max 200 reports / 100 active) | OS file ACL (`0600`), atomic rename write | Deduplicated by `control_report`, queried via `control_reports`, triaged via `control_report_update` |

## 9. Interfaces

- **Suite Hub Entry (`scripts/hub.ts` declared in `.litemcp/suite.json`):** Exports an async builder returning `Record<string, RpcHandler>` for all 20 provider `read` servers mounted by `litemcp serve` at `POST /mcp/<provider>`.
- **Stdio MCP Servers (`packages/core/run-mcp.ts --tier write`):** Exposes each provider's `write` tools (and opted-in `privileged` tools requiring exact `confirm`).
- **Canonical Hook CLI:** Each hook script implements `CanonicalHookInput` stdin parsing and `CanonicalHookResult` stdout serialization executed via `litemcp dispatch` / `litemcp hook --from canonical`.
- **CLI & Template Scripts (`package.json`):** `pnpm run sync`, `pnpm run check`, `pnpm test`, `pnpm run evals`, `pnpm run ci`, `pnpm run templates:test`, `pnpm run validate`.

## 10. Security

- **Authentication & credential isolation:** Separate `read` vs. `write` CLI credentials configured per provider (`ops-msgraph` authenticates directly via OAuth2 v2 PKCE + rolling refresh tokens in `0600` `~/.ops/msgraph/connections.json` with single-flight disk re-read locking); `ops-*-read` binds strictly to `127.0.0.1:47821` with `Host`, `Origin`, and `timingSafeEqual` Bearer checks enforced by `litemcp serve`.
- **Defense in depth:**
  1. `beforePrompt` & `beforeMcp` / `beforeShell` secret scanners block credentials before prompt or tool dispatch.
  2. Provider allowlists (`scope.owners`, `allowedTeams`, `allowedRegions`, `allowedAccounts`, `allowedRecipientDomains`) reject out-of-scope targets server-side even on harnesses without hooks.
  3. Subprocesses spawn with `shell: false` argument arrays, path traversal rejection (`..`, symlink/real-path fencing), output redaction, and size truncation.
  4. Audit logs record tool calls and hook blocks in redacted daily JSONL files.

### Threat model

| Boundary | Threat (STRIDE) | Scenario | Mitigation | Task |
| --- | --- | --- | --- | --- |
| Prompt & MCP boundary | Information Disclosure | User or model inlines API key or secret into prompt or MCP arguments | Fail-closed `findSecrets` block on `beforePrompt`, `beforeShell`, `beforeMcp` + output `redact()` | T-004 |
| Shell guardrail boundary | Elevation / Tampering | Agent tries to edit `guardrails.ts` / `~/.ops/config.json` or force-push `main`/`dev` | Immutable `TAMPER_RULES` (`guard-tamper`) + `GITOPS_RULES` enforced before execution | T-004 |
| Shared HTTP read hub | Elevation of Privilege | Un-hooked local caller sends mutation request to shared loopback HTTP port | Mount strictly `read`-tier handlers in `hub.entry`; keep `write`/`privileged` exclusively on per-harness `stdio` | T-006 |
| Non-hook harnesses | Spoofing / Scope Abuse | Codex/OpenCode/Copilot cannot run `beforeMcp` client hooks | Enforce schema validation, flag-injection regexes, `scope` allowlists, and `confirm` inside server handlers | T-007, T-009 |
| Copier supply chain | Tampering | Compromised dependency or unpinned GitHub Action introduced into generated projects | Exact-pin all `package.json` deps, SHA-pin CI Actions, verify `uv sync --locked` / `--frozen-lockfile` | T-012 |

## 11. Observability

- **Structured stderr logs:** `packages/core/logger.ts` logs `<ISO-timestamp> [LEVEL] [component] message` to `stderr`, reserving `stdout` for MCP JSON-RPC and canonical hook responses.
- **Audit trail:** Every MCP invocation and non-allow hook decision records redacted metadata in `~/.ops/audit/YYYY-MM-DD.jsonl`, summarized via `control_audit`.
- **Suite feedback & triage:** `ops-control` records redacted, home-path-scrubbed, deduplicated local reports in `~/.ops/feedback/reports.json` (`control_report`, `control_reports`, `control_report_update`, `ops reports`) with untrusted-data notices so the `suite-maintainer` agent (`suite-maintainer` skill) verifies claims against code, audit logs, and tests before acting.

| SLI | SLO | Window | Alert | Runbook |
| --- | --- | --- | --- | --- |
| Full suite CI pass rate | 100% pass across Ubuntu and Windows | Per PR/push | `CiSuiteVerifyFailed` | [CI triage](docs/runbook.md#monitoring-and-alerts) |
| Canonical schema sync | 100% of 26 plugins pass `.litemcp/` & `sync-core` checks | Per commit | `CanonicalSchemaDrift` | [Schema resync](docs/runbook.md#monitoring-and-alerts) |
| Read hub health rate | `200 OK` on `/health` with all 20 read routes | On `litemcp doctor` | `ReadHubUnavailable` | [Hub recovery](docs/runbook.md#monitoring-and-alerts) |
| Hook fail-closed false crash rate | 0 unhandled hook crashes | Weekly | `GuardrailFailClosedTrip` | [Hook triage](docs/runbook.md#monitoring-and-alerts) |
| Provider credential readiness | Valid `*_whoami` response on active providers | Pre-session | `ProviderAuthExpired` | [Re-auth](docs/runbook.md#monitoring-and-alerts) |

## 12. Scalability and performance

- **Single-process shared read hub:** Consolidating all 20 read servers into `hub.entry` hosted by `litemcp serve` reduces workstation memory from `20 * N_harnesses` Node processes to 1 shared HTTP process.
- **Multiplexed hook dispatch:** Compiling with `litemcp compile --multiplex` replaces up to ~20 subprocess spawns per tool event with 1 `litemcp dispatch` invocation filtered in-memory before spawning matching scripts (`concurrency: 4`).
- **Cached compiled target directories:** Harnesses read static compiled bundles with zero network fetches at startup.

## 13. Resilience and disaster recovery

| Failure | Impact | Detection | Handling | RTO |
| --- | --- | --- | --- | --- |
| Read hub process down | Read-tier MCP calls fail connection | `/health` probe or `ECONNREFUSED` | `litemcp mcp-proxy --autostart` restarts `litemcp serve`; fallback manual start | <= 5 s |
| Provider CLI rate limit or expired auth | Individual provider tool errors cleanly | Non-zero CLI exit / 401 `ToolError` | Re-auth via provider `onboarding.signIn` command (`*_whoami` verifies recovery) | <= 2 min |
| Hook timeout or crash | Tool call blocked fail-closed (`deny`) | Hook error log in `~/.ops/audit/` | Inspect log, fix hook script, verify with `pnpm test`, recompile target harness | <= 5 min |
| Workstation loss | Local bundles and tokens lost | New machine bootstrap | Clone `mujakayadan/tickit`, run `litemcp compile` + `litemcp serve` + CLI logins | <= 20 min |

## 14. Environments and delivery

- **Branching (One-way GitOps):** `<github-user>/<type>/<kebab-name>` -> `dev` (squash-merge with all CI checks green) -> `main` (promote PR merge commit). Zero reverse `main -> dev` PRs; `.github/workflows/release.yml` tags `vX.Y.Z` directly on `main`.
- **CI Workflows:** `.github/workflows/ci.yml` (`verify` on `ubuntu-latest` and `windows-latest`, `templates` for `python`, `typescript`, `java`), `.github/workflows/pr-policy.yml`, `.github/workflows/release.yml`.

## 15. Cost

| Service | Environment | Assumption | Monthly estimate |
| --- | --- | --- | --- |
| Workstation MCP & Hook Runtime | Local | Runs natively under Node.js `>= 24` on developer hardware | \$0 |
| GitHub Actions CI & Releases | GitHub | Public repo standard runners within GitHub Free | \$0 |

## 16. Open source and dependencies

`tickit` keeps **zero third-party runtime dependencies** inside `packages/core/` and all plugins. External CLIs and dev tooling remain strictly separated:

| Component | Purpose | Version | License | Scorecard | Verdict | Rationale |
| --- | --- | --- | --- | --- | --- | --- |
| `litemcp` | Canonical compiler, hook multiplexer, stdio-to-HTTP proxy, and HTTP MCP hub | >= 0.4.0 | MIT | Maintainer-owned | Adopt | Eliminates duplicate `ops serve` and compiles canonical `.litemcp/` across 7 harnesses |
| Node.js built-ins (`node:*`) | Subprocesses, filesystem, crypto, HTTP client | >= 24 | MIT | N/A (runtime) | Adopt | Native TypeScript execution and zero-dep cold-start speed |
| `@biomejs/biome` | Formatting and linting | 2.6.9 | MIT/Apache-2.0 | >= 7 | Adopt | Single fast lint/format tool across all plugins and scripts |
| `typescript` | Strict static type checking | 7.0.2 | Apache-2.0 | >= 8 | Adopt | Enforces `erasableSyntaxOnly`, `noUncheckedIndexedAccess`, exhaustive unions |
| `vitest` | Unit and integration test suite | 5.1.2 | MIT | >= 7 | Adopt | Fast TypeScript-native test execution in CI |
| `@j178/prek` | Git pre-commit and pre-push hook runner | 0.5.11 | MIT | >= 7 | Adopt | Enforces local format, typecheck, and test gates before PR creation |

| Exemplar | What this design takes from it | License |
| --- | --- | --- |
| `litemcp` canonical IR & ONNX compiler model | Compile-once source `.litemcp/` decoupled from target harness manifests (`ADR-0002`) | MIT |
| Copier project template ecosystem | Version-tagged reproducible scaffolding (`vX.Y.Z`) with integrated CI/standards updates | MIT |

## 17. Decisions

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](docs/adr/0001-record-architecture-decisions.md) | Record architecture decisions under `docs/adr/` | Accepted |
| [0002](docs/adr/0002-canonical-litemcp-source-format.md) | Canonical `.litemcp/` plugin source format with zero legacy compatibility | Accepted |
| [0003](docs/adr/0003-hybrid-mcp-hub-and-stdio-writes.md) | Hybrid MCP transport: shared `litemcp serve` read hub and per-harness stdio writes | Accepted |
| [0004](docs/adr/0004-canonical-hooks-and-harness-capability-matrix.md) | Canonical hook enforcement and graceful degradation across non-hook harnesses | Accepted |
| [0005](docs/adr/0005-rebrand-tickit-and-copier-gitops.md) | Rename repository to `tickit` with integrated Copier templates and one-way GitOps | Accepted |

## 18. Risks

| Risk | Likelihood | Impact | Mitigation | Owner |
| --- | --- | --- | --- | --- |
| Coordinated schema contract across `litemcp` and `tickit` manifests | Medium | High | Validate `.litemcp/` suite & plugin contracts in `pnpm run ci` and 7-harness `litemcp compile` smoke checks | Maintainer |
| Non-hook harnesses bypass `ops-core` shell rules | Medium | Medium | Enforce strict validation, scope allowlists, and `confirm` inside server handlers plus prominent README matrix | Maintainer |
| Template source drift in generated `.copier-answers.yml` files | Low | Low | Point `_src_path` at `https://github.com/mujakayadan/tickit.git` before running `copier update` | Maintainer |
| Upstream harness manifest format drift | Medium | Medium | Delegate all target compilation exclusively to tested `litemcp` adapters (`src/adapters/*.ts`) | Maintainer |

## 19. Glossary

| Term | Meaning |
| --- | --- |
| `tickit` | Canonical, least-privilege plugin toolkit (`Agen:tic tool:kit`) and Copier template repository |
| Canonical format | Harness-neutral `.litemcp/suite.json` + `.litemcp/plugin.json` source layout compiled by `litemcp` |
| Provider tier | Risk level on `tickit` MCP tools: `read` (shared HTTP), `write` (stdio + approval), `privileged` (opt-in + typed `confirm`) |
| `litemcp serve` | Shared loopback Streamable HTTP hub (`127.0.0.1:47821`) hosting `tickit` read handlers + stdio MCP backends |
| Guarded vs. Guided harness | Harnesses with lifecycle hooks (`Cursor`, `Antigravity`, `Claude Code`, `Gemini CLI`) vs. rules/skills/MCP-only (`Codex`, `OpenCode`, `Copilot`) |
