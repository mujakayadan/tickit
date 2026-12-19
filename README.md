<p align="center">
  <img src="docs/assets/hero.svg" alt="Tickit gives coding agents three levels of access. Read build logs automatically, ask before rebuilding a preview, and keep production locked by default." width="100%" />
</p>

<p align="center">
  <a href="#get-started"><strong>Get started</strong></a> ·
  <a href="docs/plugins.md"><strong>Browse plugins</strong></a> ·
  <a href="docs/safety.md"><strong>Explore safeguards</strong></a> ·
  <a href="docs/setup.md"><strong>Supported agents</strong></a>
</p>

Your build failed. The logs are in Vercel, the change is in GitHub, and the team is waiting for an update in Teams. **Tickit lets your coding agent follow that trail in one conversation.** You decide whether it can rerun the build or post the update.

Tickit bundles tools, specialist skills, and automatic reviews for coding agents. It uses [litemcp](https://github.com/mujakayadan/litemcp) to bring the same workflows to Cursor, Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, and GitHub Copilot.

## What can I ask it to do?

| Task | Try asking |
| --- | --- |
| **Diagnose a deployment** | “Compare the failed Vercel build with the last successful one. Which GitHub change should I check first?” |
| **Review a change** | “Check this diff for security risks, slow queries, coding standards, and docs that no longer match.” |
| **Start a project** | “Scaffold a TypeScript service, draw the architecture, and write a runbook for the team.” |
| **Pick up where you left off** | “Find our saved decision about retries and show me where the code implements it.” |
| **Coordinate a release** | “Find a time on our calendars and draft a release update for Teams or Gmail.” |
| **Publish research** | “Find related papers, build a BibTeX file, and prepare a LaTeX paper for Zenodo.” |

[Explore the full catalog](docs/plugins.md) for AWS, DigitalOcean, Google Workspace, Microsoft 365, Bitwarden, and other integrations.

## What changes when you give an agent access?

With Tickit, permission to investigate a failed deployment doesn't give the agent permission to ship it. For example, the Vercel plugin treats these as three separate decisions.

- **Read** · The agent can inspect build logs without interrupting you for each lookup.
- **Write** · Rebuilding a preview asks for your approval and targets preview only.
- **Privileged** · Production promotion is off by default. Once enabled, it requires approval and confirmation of the exact deployment.

You can limit access to specific repositories or cloud accounts and inspect a redacted audit log. [Guardrails](docs/safety.md) also check shell commands, while [automatic reviews](docs/plugins.md#automatic-code-review) flag issues after edits.

## Get started

Paste this into your coding agent.

```text
Set up https://github.com/mujakayadan/tickit on this machine.
```

Review the install prompts, restart your agent, and sign in to the services you want from your terminal. With GitHub connected, try asking *“Why did the latest CI run fail?”*

Prefer a [manual setup](docs/setup.md#per-harness-setup)? Compiling the suite for Codex took **398 ms** in a [local benchmark](docs/development.md#codex-compile-benchmark) (median of five runs, excluding installation and sign-in).

---

**Would this help your team?** [Star Tickit on GitHub](https://github.com/mujakayadan/tickit) ⭐

[CLI and configuration](docs/reference.md) · [Development](docs/development.md) · [MIT license](LICENSE)

## Investigation readiness

Run `ops doctor --investigation control --json` from the worker to verify the running read hub with control_status. For GitHub identity access select `ops doctor --investigation github --json`. Each check uses authenticated discovery and an actual read. No other credentials are probed. A transient transport failure permits one retry with the same credential and fresh discovery. A denial or invalid result stops the check. Retain the run ID and remedy when escalating. A successful identity check does not establish access to a particular resource. Local Git investigations need neither route.
