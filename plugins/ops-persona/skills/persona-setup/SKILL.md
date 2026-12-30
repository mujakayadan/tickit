---
name: persona-setup
description: Configure ops-persona providers (ElevenLabs, HeyGen, Tavus, or self-hosted local-http), install FFmpeg, and enroll voice, visual avatar, and authentic multi-register writing style profiles in the local vault. Use when setting up ops-persona, enrolling writing style from user corpora, checking readiness, or connecting a local inference server.
---
# Persona setup

`ops-persona` keeps biometric profile bindings, render jobs, and content-addressed media caches locally under `~/.ops/persona/` (override with `OPS_PERSONA_DIR`). Raw samples and provider keys are never written into project repositories.

## 1. Check readiness

Call `persona_status` (`ops-persona-read`). Verify:

- `ffmpeg.available` is `true` (if not, run `ops setup ops-persona` or install FFmpeg via `winget install Gyan.FFmpeg` / `brew install ffmpeg`).
- At least one voice provider (`ELEVENLABS_API_KEY` or `OPS_PERSONA_LOCAL_URL`) is configured.
- At least one avatar provider (`HEYGEN_API_KEY`, `TAVUS_API_KEY`, or `OPS_PERSONA_LOCAL_URL`) is configured.

### Credential configuration (`~/.ops/persona.env`)

Both `ops-persona-read` (HTTP hub) and `ops-persona-write` (stdio subprocess) resolve `ELEVENLABS_API_KEY`, `HEYGEN_API_KEY`, `TAVUS_API_KEY`, `OPS_PERSONA_LOCAL_URL`, and `OPS_PERSONA_DIR` in order from:

1. Process environment variables (`process.env`).
2. `~/.ops/persona.env` (or `$OPS_HOME/persona.env`), parsed as `KEY=VALUE` lines and hot-reloaded on every call so desktop harnesses that spawn stdio write servers with a minimal environment pick up credentials immediately without restarting.
3. Windows user environment (`HKCU\Environment`) on Windows hosts.

Keep `~/.ops/persona.env` restricted to owner-only permissions (`chmod 600 ~/.ops/persona.env` / `mode 0600`) or populate keys blindly with `ops-bitwarden` (`bitwarden_inject_env`). Never paste secret values into chat or commit them.

## 2. Guided single-recording onboarding (2-minute calibration video)

Record **one** ~2-minute front-facing 1080p video reading a phonetically varied script. `persona_enroll_voice` automatically extracts a clean 192 kbps mono `.mp3` track via FFmpeg (staying well under ElevenLabs' 11 MB per-file cap), and `persona_enroll_avatar` auto-compresses videos above 45 MB to fit HeyGen's 50 MB `/v3/assets` limit, so the same recording trains both your voice and avatar.

**Recording checklist:**

- **Camera:** 1080p, eye-level, head & shoulders framed, even front lighting, neutral background.
- **Audio:** Quiet room, active microphone verified, consistent mic distance.
- **Idle frames:** Hold a 2-second silent smile with your mouth closed at the start and end, and pause 1 second between paragraphs so video-trained avatars learn clean listening frames.

**Built-in calibration script (~2 minutes at natural pace):**

> *[2-second silent pause, mouth closed, looking at the lens]*
> Hi, I'm recording this calibration sample to build my personal voice and video presenter profile. Over the next two minutes, I'll speak at my normal pace—mixing conversational explanations, technical walkthroughs, and a few questions—so the model captures how I actually sound and move when I present a product.
> `[pause]`
> When we build developer tools, the hardest part is rarely writing the first prototype. It's keeping the architecture clean, verifiable, and fast as the system grows. Think about a typical release pipeline: you cut a feature branch, run automated linting, type-checking, and contract evaluations, open a pull request, and wait for every check to go green before promoting to production.
> `[pause]`
> Why does that matter in practice? Because small friction adds up quickly! If a workflow requires five manual steps, people skip it. When it runs end-to-end with clear guardrails, zero hidden state, and fast feedback, you can ship ten times faster with far more confidence.
> `[pause]`
> Let's walk through a quick product example. On the left side of the screen, you'll see the main dashboard with live metrics, active deployments, and recent activity. Clicking into any project opens its timeline—showing version 2.4.1 deployed in forty-two seconds, three hundred eighty-five passing tests, and zero regressions. From there, you can inspect logs, compare configurations, or trigger a rollback with a single confirmation.
> `[pause]`
> That's really the goal: practical engineering that stays out of your way and lets you focus on the problem that actually matters. Thanks for watching—let's dive in.
> *[2-second silent pause, mouth closed, looking at the lens]*

## 3. Pre-check sample quality before uploading

Always run `persona_check_sample` (`ops-persona-read`) on the recording before calling enrollment tools:

- Catches silent/muted microphones (`maxVolumeDb <= -60 dB`), clipping (`>= -0.5 dB`), quiet audio (`< -38 dB`), short duration (`< 30s`), and sub-720p video before spending provider credits.
- Fix any `severity: "error"` issues (such as a muted mic) and re-record before proceeding.

## 4. Enroll or bind a profile

Every enrollment or new profile requires `consentConfirmed: true` to record explicit subject consent:

- **Single-recording enroll**: call `persona_enroll_voice` with the `.mp4`/`.mov` path (FFmpeg extracts a 192 kbps mono `.mp3` automatically) and `persona_enroll_avatar` with the same video (auto-compressed if > 45 MB) or portrait photo.
- **Bind pre-trained IDs**: call `persona_profile_set` with `name`, `consentConfirmed: true`, `voiceProvider`, `voiceId`, `avatarProvider`, `avatarId`, `avatarMode: "talking_head"`, `avatarType: "video"`, `framing: "pip"`, and `background: "chroma"`.

## 5. Linguistic writing style enrollment (with AI-contamination filtering)

`ops-persona` also models how the user writes across registers (`general`, `chat`, `email`, `technical-review`, `academic-essay`, `spoken-narration`) in `~/.ops/persona/styles/<profile>.json` (`mode 0600`) so messages, emails, PRs, cover letters, and narration scripts drafted on the user's behalf sound like the user rather than generic RLHF prose.

- **Screen for AI-assisted texts first:** Real sent-mail and GitHub histories often contain AI-drafted or AI-polished items alongside organic writing. `persona_style_enroll` automatically scores every sample's authenticity (`humanScore` in `[0, 1]`), uses high-confidence organic samples (and pre-2022-11-30 timestamps or `trustedHuman: true` items) as an anchor core, and excludes suspected AI-contaminated texts below `minHumanScore` (default `0.65`). Use `persona_style_check` with `authenticityOnly: true` to pre-screen candidate samples before enrollment.
- **Enroll multi-register samples:** Call `persona_style_enroll` (`consentConfirmed: true`) with `samples` grouped by `register` and optional `language` (`en`, `tr`, etc.) or `intent`. Quoted replies, fenced code blocks, secrets, emails, and phone numbers are stripped automatically.
- **Refine explicit rules and banned clichés:** Call `persona_style_set` to record `directives`, `preferredPhrases`, `bannedPhrases`, register `greetings`/`signOffs`, and verified contrastive `exemplars`.
- **Condition and lint outbound drafts:** Call `persona_style_get` for the target register before writing in the user's name, and run `persona_style_check` on the draft before sending or publishing.

## 6. Optional: self-hosted `local-http` backend

To avoid cloud billing or run 3D Gaussian Splatting (`mode: "3d"`), point `OPS_PERSONA_LOCAL_URL` to a local HTTP server (for example `http://127.0.0.1:8765`, backed by F5-TTS/Chatterbox for voice and LivePortrait/MuseTalk/GAGAvatar for video) implementing:

- `POST /voice/enroll` (multipart `name`, `files`) → `{ "voiceId": "..." }`
- `POST /voice/synthesize` (JSON `{ voiceId, text, modelId, speed }`) → `{ "audioBase64": "...", "durationMs": 4200, "wordTimings": [...] }`
- `POST /avatar/enroll` (multipart `name`, `mode`, `files`) → `{ "avatarId": "..." }`
- `POST /avatar/render` (multipart `avatarId`, `framing`, `background`, `audio`) → `{ "jobId": "..." }`
- `GET /avatar/jobs/:id` → `{ "status": "queued|running|done|failed", "videoBase64": "...", "durationMs": 4200, "error": { "code": "...", "message": "...", "detail": "..." } }`

## 7. Optional local background removal

For ordinary PiP footage, install the isolated CPU matting environment from the suite root with Python 3.12 and uv. Use the profile vault root instead of `~/.ops/persona` when `OPS_PERSONA_DIR` is set.

```sh
uv venv --python 3.12 ~/.ops/persona/matting
uv pip sync --python ~/.ops/persona/matting plugins/ops-persona/compositor/requirements.txt
```

Set `removeBackground: true` on PiP scenes. MediaPipe generates a soft mask locally from a scaled presenter clip. Review fast hand movements, hair and glasses. Native transparency and green-screen compositing need only FFmpeg.
