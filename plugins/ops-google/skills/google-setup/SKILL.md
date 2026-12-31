---
name: google-setup
description: Set up dedicated YouTube authorization or troubleshoot the ops-google tools (Gmail, Calendar, People/contacts, Meet and Drive through the gog CLI). Use when google_whoami reports that gog is not authorized, a Google call fails with 401/403 or consent errors, or the user wants to add another Google account.
---

# Google setup

The ops-google tools call Gmail, Calendar, contacts and profile (People API), Meet and Drive through [gog](https://gogcli.sh/) (`gog`). The CLI owns OAuth and the token cache; never read, print or copy refresh tokens, `client_secret_*.json` contents, or keyring material, and never create OAuth client secrets for a desktop app (public client only).

Google Chat is out of scope for this plugin.

## 1. Install
`ops setup ops-google`, then `gog --version`.

- Windows: winget package `steipete.gogcli`.
- macOS/Linux: `brew install openclaw/tap/gogcli`.
- Otherwise follow https://gogcli.sh/install.html.

## 2. Google Cloud project and OAuth client (once)
gog signs in with a Desktop OAuth client the user owns.

1. Open https://console.cloud.google.com/projectcreate and create a project (any name).
2. Enable APIs: Gmail API, Google Calendar API (`calendar-json.googleapis.com`), People API, Google Drive API, Google Meet API (API library → search each → Enable).
3. OAuth consent screen: User type **External**, add the user's email as a test user if the app stays in Testing. For personal ongoing use, open **Audience** and **Publish app** (In production) so refresh tokens do not expire after seven days; an unverified personal app still works for the owner (100-user lifetime cap, consent warning).
4. Create credentials: **OAuth client ID** → Application type **Desktop app** → Download JSON.
5. Store it (copies into gog's config; do not commit the file):

```powershell
gog auth credentials ~/Downloads/client_secret_*.json
```

## 3. Sign in
The user runs this in their own terminal (it opens a browser):

```powershell
ops google login you@gmail.com
```

Pass `--with-youtube` to continue straight into YouTube OAuth in the same command (`ops google login you@gmail.com --with-youtube`), or pass `--force-consent` when refreshing consent. This authorizes Gmail, Calendar, Drive, Contacts, People, and Meet in `gog`.

Then run `ops google status` or call `google_whoami` to confirm. Add another mailbox the same way (`ops google login other@gmail.com`). Tools auto-pick an account when several are stored; pass `account` on a tool or set `providers.google.account` to prefer one.

## 4. Settings (`~/.ops/config.json`)
```json
{ "providers": { "google": { "timeZone": "America/New_York", "account": "you@gmail.com", "scope": { "allowedRecipientDomains": ["example.com"] } } } }
```
- `timeZone`: default zone for calendar create when the tool call omits one.
- `account`: preferred Google account when several are authorized (optional; otherwise first by email).
- `scope.allowedRecipientDomains`: mail, forwards, invitations and Drive shares may only reach these domains (and their subdomains).

## 5. Optional YouTube release access

Enable **YouTube Data API v3** on the same Google Cloud project you created in step 2 (or another Google Cloud project you control with a **Desktop app** OAuth client JSON). Keep client JSON files outside repositories.

Run `ops google youtube-login` in your own terminal (or pass `--with-youtube` to `ops google login`). It binds a loopback callback on `127.0.0.1`, requests only least-privilege YouTube scope (`https://www.googleapis.com/auth/youtube.force-ssl` by default, or pass `--readonly` for `youtube.readonly`; never `cloud-platform`), awaits token exchange before reporting success in the browser, and stores tokens in `~/.ops/google/youtube/credentials.json` (mode `0600`, or `$OPS_HOME/google/youtube/credentials.json`).

Google's token endpoint requires `client_secret` for Desktop OAuth clients, and `gogcli` stores `client_secret` in the OS keyring by default rather than in `gogcli/credentials.json`. Pass `--client-file` once with your downloaded Google Cloud Desktop OAuth JSON — `ops google youtube-login` caches it in `~/.ops/google/youtube/client.json` (mode `0600`) so subsequent runs need no `--client-file` (it also reuses `gogcli/credentials.json` automatically if `client_secret` is stored there):

```powershell
# First time (caches client to ~/.ops/google/youtube/client.json at mode 0600):
ops google youtube-login --client-file "C:/private/client_secret_....json"

# Subsequent runs reuse the cached client automatically:
ops google youtube-login
```

Pass `--no-open` (or set `OPS_GOOGLE_NO_OPEN=1`) to print `OPS_GOOGLE_YOUTUBE_AUTH_URL=...` without opening the OS browser automatically. This dedicated connection is independent of the gog mailbox (because `gog` only supports read-only YouTube commands, not video/caption uploads or visibility updates) and does not require the Google Cloud CLI (`gcloud`). Access tokens refresh directly against `https://oauth2.googleapis.com/token`. Never paste authorization URLs, codes, `client_secret` JSON, or tokens into chat.

Verify readiness in the terminal with `ops google status` (or `ops doctor`), and verify the exact channel in chat with `google_youtube_channel`. Calling `google_youtube_channel` with no arguments returns `{ connected: false, ... }` when YouTube OAuth is not yet configured (with `expired: true` when a stored refresh token expired or was revoked), or the authenticated channel ID, title, and scopes when connected. For read-only public channel discovery without upload authorization, pass `handle` (e.g. `"@channel"`) or `channelId` (`"UC..."`) — it uses `YOUTUBE_API_KEY` when set, existing YouTube OAuth when connected, or YouTube's public feed/channel metadata with zero credentials. If the authenticated channel differs, re-run `ops google youtube-login` under the intended identity. Enable `providers.google.allowPrivileged` (via `control_privileged_set` with `provider: "google"`, `allowPrivileged: true`, `confirm: "privileged:google:enable"`) to expose `google_youtube_publish`, which changes an unscheduled video's visibility between `public`, `unlisted`, and `private`. Keep `providers.google.scope.allowedRoots` restricted to release assets. Google can [restrict API uploads to private visibility](https://developers.google.com/youtube/v3/docs/videos#status.privacyStatus) until the project passes an audit.

## Troubleshooting
- `gog is not authorized` / missing refresh token: step 3; if the Cloud app is still in Testing, publish it or re-run `ops google login <you@gmail.com> --force-consent` weekly.
- `403` on `people/me` / missing `profile` scope: include `people` in `--services` (distinct from `contacts`) and re-run `ops google login <you@gmail.com> --force-consent`.
- `403` / insufficient scopes: re-run `ops google login <you@gmail.com> --force-consent`; enable the matching API on the Cloud project.
- YouTube `403`: `google_youtube_channel` and other YouTube tools report the allowlisted Google error reason (`accessNotConfigured`, `insufficientPermissions`, `quotaExceeded`, `dailyLimitExceeded`, `youtubeSignupRequired`, `forbidden`) with next steps — enable YouTube Data API v3, re-run `ops google youtube-login`, confirm the account has a YouTube channel, or wait for daily quota reset.
- Meet tools fail on a brand-new project: enable **Google Meet API**; calendar `--with-meet` still works via Calendar API for many personal accounts.
- Never paste `client_secret` JSON or tokens into chat.
