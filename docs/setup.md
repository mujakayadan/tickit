# Set up Tickit

[Tickit](../README.md) · [Setup](setup.md) · [Plugins](plugins.md) · [Safety](safety.md) · [CLI and configuration](reference.md) · [Development](development.md)

## Harness support and capability matrix

`tickit` compiles cleanly to the following `litemcp` target harnesses. Hook enforcement depends on whether the host harness supports lifecycle hooks:

| Harness | Mode | Lifecycle hooks | Rules & skills | MCP transport & safety |
|---|---|---|---|---|
| **Cursor** | **Guarded** | Full (`litemcp dispatch` multiplexed `sessionStart`, `beforePrompt`, `beforeShell`, `beforeMcp`, `afterShell`, `afterMcp`, `afterFileEdit`, `stop`) | compiled Cursor rules, `skills/`, `agents/` | Shared HTTP read hub + stdio write/privileged servers + fail-closed client hooks |
| **Antigravity** | **Guarded** | Full (`litemcp dispatch` multiplexed `PreToolUse`, `PostToolUse`, `BeforeAgent`, `AfterAgent`, `SessionStart`) | `rules/*.md`, `skills/`, `agents/` | `--stdio-env-proxy` (`litemcp mcp-proxy --autostart`) + stdio write servers + fail-closed client hooks |
| **Claude Code** | **Guarded** | Full (`hooks/hooks.json` via `litemcp hook --from claude-code`) | `rules/*.md`, `skills/`, `agents/` | Loopback HTTP read hub (`.mcp.json`) + stdio write servers + fail-closed client hooks |
| **Gemini CLI** | **Guarded** | Full (`hooks/hooks.json` `BeforeTool` / `AfterTool` / `SessionStart` / `BeforeAgent` / `AfterAgent` via `litemcp hook`) | `GEMINI.md`, `skills/`, `agents/` | Loopback HTTP read hub (`gemini-extension.json`) + stdio write servers + fail-closed client hooks |
| **Codex** | **Native** | Full (`hooks/hooks.json`, Codex event names, bridged through `litemcp hook`) | `skills/`, `.codex/agents/*.toml` (synced to `~/.codex/agents/`), global `~/.codex/AGENTS.md` (synced rules) & workspace `AGENTS.md` | Native plugin manifest + `.mcp.json`; bearer tokens use Codex environment references; server-side schema, scope, and `confirm` checks enforce safety |
| **OpenCode** | **Guarded** | Full (`.opencode/plugins/litemcp-hooks.js` `tool.execute.before` / `tool.execute.after` via `litemcp hook`) | `AGENTS.md`, `.opencode/skills/`, `.opencode/agents/` | Loopback HTTP (`{env:OPS_MCP_TOKEN}`) + local write servers (`opencode.json`) + fail-closed JS plugin hooks |
| **Copilot** | **Guarded** | Full (`.github/hooks/hooks.json` `preToolUse` / `postToolUse` / `sessionStart` / `userPromptSubmitted` / `sessionEnd` via `litemcp hook`) | `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md`, `.github/skills/`, `.github/agents/*.agent.md` | Loopback HTTP + stdio write servers (`.vscode/mcp.json`) + fail-closed client hooks |

Every `write` and `privileged` tool also runs strict JSON-schema validation, path traversal guards, provider `scope` allowlists, and typed `confirm` verification inside the MCP server itself. Codex loads bundled hooks only after the user trusts the local plugin.

## Per-harness setup

### 1. Prerequisites and workstation init

Install **Git**, **Node.js `>= 24`**, **pnpm**, and **`litemcp`**, then clone `tickit` and initialize `~/.ops/`:

```sh
git clone https://github.com/mujakayadan/tickit.git ~/code/tickit
cd ~/code/tickit

# Inspect the canonical suite manifest and its plugins
litemcp inspect .

# Initialize ~/.ops/ (config.json, 0600 serve.token, OPS_MCP_TOKEN, ops launcher)
node scripts/ops.ts install

# Install missing provider CLIs (gh, doctl, aws, vercel, mermaid-cli, uv, ...)
node scripts/ops.ts setup --yes
```

Start the shared loopback read hub (or let `ops serve --background` / `litemcp mcp-proxy --autostart` manage it):

```sh
node scripts/ops.ts serve --background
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

`ops install --to codex` compiles native plugin bundles, registers them in `~/.agents/plugins/marketplace.json`, and installs them with `codex plugin add` when the Codex CLI is available. Restart Codex after compiling so the desktop app reloads the bundles. Review and trust local hooks in Codex when prompted; hook execution depends on that trust decision.

#### OpenCode

```sh
ops install --to opencode
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to opencode --out ~/.config/opencode/tickit
litemcp doctor --probe-url http://127.0.0.1:47821/health
```

#### Copilot

```sh
ops install --to copilot
# Equivalent litemcp compile:
litemcp compile ~/code/tickit --to copilot --out ~/.github/tickit
litemcp doctor --probe-url http://127.0.0.1:47821/health
```

Restart your harness session after setting `OPS_MCP_TOKEN`, then run `ops doctor` to verify CLIs, credentials per tier, and read-hub `/health`.
