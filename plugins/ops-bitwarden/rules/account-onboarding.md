---
trigger: always_on
description: Complete passwordless email OTP / magic-link signups automatically via mail verification tools; keep passwords zero-knowledge in Bitwarden.
---

# Account signup and login

- For **real personal or production accounts**, never ask for, read, display, or type plaintext passwords in chat or LLM context; keep them zero-knowledge via Bitwarden autofill (`Ctrl+Shift+L`), email OTP, or OAuth. Never solve or bypass CAPTCHAs or bot checks.
- **Non-production demo, staging, or local-dev accounts:** when the user explicitly provides or authorizes disposable demo credentials (or the app has seeded demo accounts) for recording a demo or testing a local/preview app, you **may** type them directly into the browser login form — never log, commit, or store them in memory. (`ops-bitwarden` intentionally never reads plaintext vault passwords; for automated scripts, use `bitwarden_inject_env`.)
- **Passwordless email OTP / magic-link signups do not need Bitwarden.** When a site offers "Continue with email" (6-digit code or magic link):
  1. Check mail access first (`google_auth_list` for Gmail or `msgraph_whoami` for Outlook). If Gmail returns `valid: false` (`invalid_grant`), tell the user the exact re-auth command (`gog auth add <email> --services gmail,calendar,drive,contacts,people,meet`) or offer a connected mailbox.
  2. Enter the user's email in the browser and trigger the code/link send.
  3. Call `google_mail_wait_verification` (passing `account` when multiple Gmail accounts exist) or `msgraph_mail_wait_verification` with `fromDomain` set to the service's root domain (subdomains such as `codes.<domain>` match automatically).
  4. Enter the returned OTP code or open the verified same-domain link in the same browser session to finish signing in. When using a browser subagent without MCP tools, orchestrate this across two messages: submit email and pause at the code box, fetch the OTP in the coordinator, then `send_message` the code back to the same browser subagent.
- **Email + password signups:** follow the `account-onboarding` skill (`bitwarden_search_items` → blind `bitwarden_create_login` → fill non-secret fields → pause at the password field for Bitwarden autofill).
- Pause for the user only at CAPTCHA/Turnstile checks, payment forms, password autofill, or OAuth consent screens.
