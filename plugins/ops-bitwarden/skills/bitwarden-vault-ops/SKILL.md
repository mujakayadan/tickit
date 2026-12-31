---
name: bitwarden-vault-ops
description: Search Bitwarden vault metadata, inject secrets blindly into .env files, create login items, and rotate passwords with ops-bitwarden tools. Use when inspecting vault items without exposing secrets, populating .env files from Bitwarden, creating generated logins, or rotating credentials.
---

# Bitwarden vault operations

Use metadata-only read tools to identify vault items and blind write tools to inject or rotate secrets without bringing plaintext credentials into agent context.

## Metadata-only reads (`ops-bitwarden-read`, auto-allowed)

1. Check readiness with `bitwarden_status` or `bitwarden_whoami`.
2. Browse organization structure with `bitwarden_list_folders` and `bitwarden_list_collections`.
3. Locate items with `bitwarden_search_items` (supports `search`, `url`, `folderId`, `collectionId`, `organizationId`, `trash`, `limit`) and inspect details with `bitwarden_get_item_metadata`.

Read responses include only safe metadata (`id`, `name`, `type`, `typeName`, `folderId`, `organizationId`, `collectionIds`, `username`, `uris`, `customFields` with `name`/`type` only, `favorite`, `hasPassword`/`hasTotp`/`hasNotes`, dates). Passwords, TOTP seeds, notes, cards, identities, SSH keys, password history, and custom field values are stripped before returning.

## Blind secret writes (`ops-bitwarden-write`, approval required)

Every write tool prompts for user approval. Plaintext secret values are never returned in tool output.

- **Sync vault:** `bitwarden_sync` refreshes the local CLI cache (`force: true` for a full sync).
- **Inject `.env` file (`bitwarden_inject_env`):**
  1. Look up exact item UUIDs first via `bitwarden_search_items` / `bitwarden_get_item_metadata`.
  2. Show the user the target `.env` path and each `envKey` mapping (`source`: `password`, `username`, `totp`, `notes`, or `field` with `fieldName`).
  3. After explicit user approval, pass `confirm: "inject:<basename>"` (for example `"inject:.env"` or `"inject:.env.local"`).
  4. `bitwarden_inject_env` merges keys in Node, preserves comments and unrelated keys, writes with `0o600` permissions, rejects symlinks, `.git/`, and non-allowlisted `~/.ops/` paths (only direct `~/.ops/{yarba,persona,inhouse}.env` provider credential files are permitted inside `~/.ops/`), respects `providers.bitwarden.scope.allowedRoots` for workspace targets, and returns only `{ path, keysWritten, updatedCount, createdCount }`.
- **Create generated login (`bitwarden_create_login`):** generates a 20–128 character password in Node (default 32, `includeSymbols: true`) and returns only `{ id, name, folderId, organizationId, username, creationDate, revisionDate }`.
- **Rotate login password (`bitwarden_rotate_password`):**
  1. Inspect the item with `bitwarden_get_item_metadata` and verify it is a login (`typeName: "login"`).
  2. Obtain explicit user approval naming the target item UUID and name, then pass `confirm: "rotate:<item UUID>"`.
  3. Generates a new 20–128 character password in Node, updates the item, and returns only `{ id, name, revisionDate, passwordRevisionDate, rotated }`.

## Locked or expired vault session (in-flow recovery)

When `bitwarden_status`, `bitwarden_whoami`, `bitwarden_search_items`, or a write tool reports that the vault is locked or `BW_SESSION` is missing/expired:

1. **Do not abandon the task** and never ask for the master password or `BW_SESSION` in chat.
2. Ask the user directly in-flow to run `ops bitwarden unlock` in their own terminal (after `bw login` if unauthenticated). `ops bitwarden unlock` prompts for their master password locally and writes `~/.ops/bitwarden.session` atomically at mode `0600`.
3. As soon as the user confirms, retry the `bitwarden_*` tool call immediately — both `ops-bitwarden-read` and `ops-bitwarden-write` reload `~/.ops/bitwarden.session` live on every call with zero hub or harness restart.

## Shell restrictions

Never run secret-printing or vault-exposing `bw` commands in the shell (`bw get password|totp|notes|exposed|exposure|item|attachment`, `bw list items`, `bw export`, `bw unlock --raw`, `bw login --raw`, `bw serve`, or `--session=...`). Those commands are denied by `beforeShell`; mutating `bw` CLI commands prompt for approval.
