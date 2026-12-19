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
gog auth add you@gmail.com --services gmail,calendar,drive,contacts,people,meet
```

Then call `google_whoami` to confirm. Add another mailbox the same way (`gog auth add other@gmail.com --services …`). Tools auto-pick an account when several are stored; pass `account` on a tool or set `providers.google.account` to prefer one.

## 4. Settings (`~/.ops/config.json`)
```json
{ "providers": { "google": { "timeZone": "America/New_York", "account": "you@gmail.com", "scope": { "allowedRecipientDomains": ["example.com"] } } } }
```
- `timeZone`: default zone for calendar create when the tool call omits one.
- `account`: preferred Google account when several are authorized (optional; otherwise first by email).
- `scope.allowedRecipientDomains`: mail, forwards, invitations and Drive shares may only reach these domains (and their subdomains).

## 5. Optional YouTube release access

Install the [Google Cloud CLI](https://cloud.google.com/sdk/docs/install) and enable YouTube Data API v3 for a project you control. Use a Desktop OAuth client for that project. Keep the downloaded client JSON outside repositories. The channel owner runs the following in a fresh terminal, selecting the intended YouTube identity in the browser. Replace the example file path. Use the configured `OPS_HOME` in place of `~/.ops` when applicable.

PowerShell

```powershell
$env:CLOUDSDK_CONFIG = Join-Path $HOME '.ops/google/youtube'
gcloud auth application-default login --client-id-file="C:/private/youtube-client.json" --scopes=https://www.googleapis.com/auth/youtube.force-ssl --disable-quota-project
```

macOS or Linux

```sh
CLOUDSDK_CONFIG="$HOME/.ops/google/youtube" gcloud auth application-default login --client-id-file="$HOME/private/youtube-client.json" --scopes=https://www.googleapis.com/auth/youtube.force-ssl --disable-quota-project
```

This dedicated connection is independent of the gog mailbox. Close the setup terminal afterwards. The plugin obtains a short-lived access token through gcloud. Never paste credentials or authorization codes in chat. Verify the exact channel with `google_youtube_channel`. If the channel differs, repeat consent under the intended identity. The owner may enable `providers.google.allowPrivileged` in their own settings to expose the publication tool. Keep `providers.google.scope.allowedRoots` restricted to release assets. Google can [restrict API uploads to private visibility](https://developers.google.com/youtube/v3/docs/videos#status.privacyStatus) until the project passes an audit.

## Troubleshooting
- `gog is not authorized` / missing refresh token: step 3; if the Cloud app is still in Testing, publish it or re-run `gog auth add … --force-consent` weekly.
- `403` on `people/me` / missing `profile` scope: include `people` in `--services` (distinct from `contacts`) and re-run step 3 with `--force-consent`.
- `403` / insufficient scopes: re-run step 3 with the full `--services` list; enable the matching API on the Cloud project.
- Meet tools fail on a brand-new project: enable **Google Meet API**; calendar `--with-meet` still works via Calendar API for many personal accounts.
- Never paste `client_secret` JSON or tokens into chat.
