<p align="center">
  <img src="docs/assets/hero.svg" alt="Tickit. Your agent investigates a failed build. You decide whether to open an issue." width="100%" />
</p>

<p align="center">
  <a href="docs/setup.md"><strong>Setup guide</strong></a> ·
  <a href="docs/plugins.md"><strong>Explore plugins</strong></a> ·
  <a href="docs/safety.md"><strong>How approvals work</strong></a>
</p>

**Let your coding agent investigate. Keep control of what changes.** Tickit connects your agent to GitHub, cloud platforms, and your inbox through [litemcp](https://github.com/mujakayadan/litemcp).

## Get started

Paste this into Cursor, Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, or GitHub Copilot.

```text
Set up https://github.com/mujakayadan/tickit on this machine.
```

Review the install prompts and restart your agent. Sign in to your chosen services from the terminal. You can also [install manually](docs/setup.md#per-harness-setup).

## Try it with GitHub

> Find the latest failed CI run in this repo. Explain what broke and show me the issue you’d open.

Tickit lets the agent read the failed logs without prompting for each lookup. You can refine the draft in chat. If you ask the agent to file it, Tickit requests approval before creating the issue.

[CLI and configuration](docs/reference.md) · [Development](docs/development.md) · [MIT license](LICENSE)
