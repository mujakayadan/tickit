---
name: account-onboarding
description: Zero-knowledge, human-in-the-loop workflow for creating or signing into web accounts via passwordless email OTP / magic links (Gmail or Outlook), Bitwarden blind password generation, or OAuth. Use when the user asks to sign up for a service, create an account, or verify a login email.
---

# Account onboarding (zero-knowledge, human-in-the-loop)

For **real personal or production accounts**, never request, read, display, or type plaintext passwords in chat or LLM context. Never solve or bypass CAPTCHAs or bot checks.

## 1. Confirm intent & check mailbox readiness

- State the exact service URL and email address to register with, and confirm the user wants to create an account and accept the service's Terms of Service.
- Check mailbox readiness before starting a signup that sends verification mail:
  - **Gmail:** call `google_auth_list` and verify the target account has `valid: true`. If expired (`invalid_grant`), give the user `gog auth add <email> --services gmail,calendar,drive,contacts,people,meet` (or offer a connected Outlook inbox).
  - **Outlook:** call `msgraph_whoami`.

## 2. Choose the auth flow

### A. Passwordless email OTP or magic link (complete end-to-end)

Do **not** stop or hand off just because no Bitwarden password item exists.

1. Open the signup/login page in the browser, enter the user's email, and click **Continue with email** (or equivalent).
2. If delegating to a `browser` subagent (which has no MCP tools), instruct it to submit the email, pause on the verification-code input screen, and reply back.
3. Call `google_mail_wait_verification` (pass `account` explicitly when multiple Gmail accounts are configured) or `msgraph_mail_wait_verification` with `fromDomain` set to the service's root domain (subdomains like `codes.example.com` match automatically).
   - Both tools validate the sender domain and return **only** extracted OTP codes and same-domain HTTPS verification links, stripping all surrounding untrusted email prose.
4. Enter the returned OTP code (or open the verified same-domain link) in the **same** browser session (`send_message` to the paused `browser` subagent) to complete sign-in.

### B. Email + password (zero-knowledge Bitwarden)

1. Check `bitwarden_search_items` first so you do not create duplicate vault entries.
2. Call `bitwarden_create_login` (`ops-bitwarden-write`, asks approval) with `name`, `username` (the user's email), and `uris` (`["https://..."]`). It generates a 32-char CSPRNG password locally in Node and saves it directly to Bitwarden without returning the password to the model.
3. Open the signup page in the browser and fill only non-secret fields (display name, email, handle, organization).
4. Pause at the password field so the user can trigger **Bitwarden autofill (`Ctrl+Shift+L`)** in the browser pane, then complete email verification via step A.3–A.4 if required.

### C. OAuth ("Continue with Google / GitHub") or human-gated steps

- Pause at OAuth consent screens, CAPTCHA/Turnstile checks, or payment forms so the user can complete them directly in the browser pane, then resume in the same tab.

### D. Non-production demo, staging, or local-dev accounts

- When the user explicitly provides or authorizes disposable demo credentials (or the app exposes seeded local/staging demo accounts) for a walkthrough, recording, or test run, you **may** type them directly into the browser form to sign in.
- Never write demo passwords into git commits, logs, or `ops-memory`. For automated Playwright/demo capture scripts backed by Bitwarden, inject secrets blindly with `bitwarden_inject_env` instead of reading them into LLM context.
