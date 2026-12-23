# How Tickit handles approvals

[Tickit](../README.md) · [Setup](setup.md) · [Plugins](plugins.md) · [Safety](safety.md) · [CLI and configuration](reference.md) · [Development](development.md)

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
| `privileged` | `ops-<p>-write` (listed as disabled until opted in) | `deny` unless `allowPrivileged`, then `ask` | Server refuses execution until `allowPrivileged: true` (`control_privileged_set`); `confirm` must match the exact target (for example `acme/app#42`, `promote:dpl_x`) |

Deliberately omitted as tools: repo, project, cluster, or database deletion, instance termination, stack deletion, and secret value reads. Shell guards deny the CLI equivalents.

### Defense in depth

1. **Credential separation.** Read and write tiers use separate CLI identities configured in `~/.ops/config.json`.
2. **Tool surface.** Read handlers never register write tools. Write tiers list privileged tools marked disabled until `allowPrivileged` is enabled so agents can discover them and ask to opt in via `control_privileged_set`; server-side `callTool` and `beforeMcp` hooks refuse execution until `allowPrivileged` is true. Read tiers run in one shared loopback HTTP hub (`litemcp serve` loading [`scripts/hub.ts`](../scripts/hub.ts)); write tiers run on per-harness `stdio`.
3. **Hooks.** Guarded harnesses evaluate canonical `beforePrompt`, `beforeShell`, and `beforeMcp` hooks via `litemcp dispatch` / `litemcp hook`, failing closed on crash or timeout.
4. **Server checks.** Every server enforces JSON-schema validation (`additionalProperties: false`, anchored patterns, flag-injection checks), path traversal containment, typed confirmation, and scope allowlists inside `callTool`, across harnesses.
5. **Output hygiene.** Tokens, keys, URL credentials, and secret fields are redacted and large outputs are truncated.
6. **Audit.** Every MCP call, hook decision, and shell command logs redacted metadata to `~/.ops/audit/YYYY-MM-DD.jsonl`.

See [ARCHITECTURE.md](../ARCHITECTURE.md) and [docs/runbook.md](runbook.md) for the full system design, threat model, and operational runbooks.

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
