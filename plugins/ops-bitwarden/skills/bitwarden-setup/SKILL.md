---
name: bitwarden-setup
description: Set up, unlock, or troubleshoot the ops-bitwarden tools (Bitwarden CLI `bw`, live `~/.ops/bitwarden.session` via `ops bitwarden unlock`, and `allowedRoots` scope fencing). Use when `bitwarden_whoami` or `bitwarden_status` reports unauthenticated or locked, when a Bitwarden session is missing or expired, or when installing the Bitwarden CLI.
---

# Bitwarden setup

`ops-bitwarden` runs the local Bitwarden CLI (`bw`) with `--nointeraction` and reads the session live per tool call from `~/.ops/bitwarden.session` (written by `ops bitwarden unlock`, mode `0600`) or host `process.env.BW_SESSION`. Never pass a master password or `BW_SESSION` to MCP arguments, shell `--session` flags, or chat.

## 1. Install `bw`

```powershell
ops setup ops-bitwarden --yes
bw --version
```

- Windows: `winget install Bitwarden.CLI` (or `@bitwarden/cli` via `ops setup`)
- macOS / Linux: `brew install bitwarden-cli` (or `@bitwarden/cli` via `ops setup`)
- Docs: https://bitwarden.com/help/cli/

## 2. Log in and unlock in your terminal (no restart needed)

If using a self-hosted or EU Bitwarden server, set it first in your terminal (`bw config server https://vault.example.com`).

Log in once (if needed), then unlock with `ops bitwarden unlock`:

```powershell
bw login
ops bitwarden unlock
```

`ops bitwarden unlock` runs `bw unlock --raw` directly in your terminal and writes the session key atomically to `~/.ops/bitwarden.session` (mode `0600`). Both `ops-bitwarden-read` and `ops-bitwarden-write` pick it up on the very next tool call with **no `ops serve --restart` and no harness restart**.

To lock and clear the saved session file when finished:

```powershell
ops bitwarden lock
```

## 3. Verify readiness

- Run `ops bitwarden status` in your terminal to check session source (`~/.ops/bitwarden.session` or `BW_SESSION`).
- Call `bitwarden_status` to inspect `status`, `unlocked`, `serverUrl`, `lastSync`, `userEmail`, and `sessionConfigured` (works even while locked).
- Call `bitwarden_whoami` to confirm the vault is unlocked and active.

## 4. Scope settings (`~/.ops/config.json`)

Optionally restrict where `bitwarden_inject_env` may write `.env` files:

```json
{
  "providers": {
    "bitwarden": {
      "scope": {
        "allowedRoots": ["~/code"]
      }
    }
  }
}
```

When `allowedRoots` is empty, `bitwarden_inject_env` accepts any valid `.env`, `.env.<suffix>`, or `<name>.env` target outside `.git/` and `~/.ops/`, plus the allowlisted direct-child provider credential files `~/.ops/yarba.env`, `~/.ops/persona.env`, and `~/.ops/inhouse.env`.

## Troubleshooting

- `unauthenticated` / `not logged in`: ask the user in-flow to run `bw login` and `ops bitwarden unlock` in their terminal, then retry on the next tool call.
- `locked` / `Missing BW_SESSION` / expired session: do not abandon the task; ask the user directly in-flow to run `ops bitwarden unlock` in their terminal (writes `~/.ops/bitwarden.session` at `0600`), wait for confirmation, and retry immediately with zero hub or harness restart.
- Interactive prompt abort (`Master password:` / `Email address:`): `bw` runs non-interactively under MCP; have the user log in and run `ops bitwarden unlock` in their own terminal, then continue in-flow.
