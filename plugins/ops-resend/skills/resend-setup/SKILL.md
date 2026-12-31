---
name: resend-setup
description: Configure Resend API access, register and verify sender domains with DNS records, and blindly provision domain-scoped sending API keys into .env or Bitwarden. Use when setting up transactional email for an app with ops-resend.
---

# Resend setup and domain verification

## 1. Authenticate locally (never paste keys in chat)

`ops-resend` reads `RESEND_API_KEY` from the process environment, `~/.ops/resend.env` (`RESEND_API_KEY=...`, mode `0600`), or `~/.ops/resend.token` (mode `0600`).

- If the master key is in Bitwarden, unlock the vault (`ops bitwarden unlock`) and call `bitwarden_inject_env` to write `~/.ops/resend.env` blindly.
- Confirm readiness with `resend_status`.

## 2. Provision and verify a sender domain

1. Call `resend_domain_list` to check whether the domain is already registered.
2. Register a new sender domain with `resend_domain_create` (returns the required DKIM/SPF `records[]`).
3. Create those DNS records at the authoritative DNS provider (`vercel_dns_record_create` or `digitalocean_domain_record_create`).
4. Trigger verification with `resend_domain_verify` and inspect progress with `resend_domain_get`.

## 3. Mint a domain-scoped sending key blindly

Call `resend_api_key_create` with `permission: "sending_access"`, the verified `domainId`, typed `confirm: "resend-key:<name>"`, and at least one blind delivery destination (`envFile` and/or `bitwardenSave`). The raw `re_...` key is written directly at mode `0600` or saved into Bitwarden and is never returned to the agent.
