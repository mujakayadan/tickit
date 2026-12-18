---
name: persona-setup
description: Configure ops-persona providers (ElevenLabs, HeyGen, Tavus, or self-hosted local-http), install FFmpeg, and enroll voice and visual avatar profiles in the local biometric vault. Use when setting up ops-persona, checking readiness, or connecting a local inference server.
---
# Persona setup

`ops-persona` keeps biometric profile bindings, render jobs, and content-addressed media caches locally under `~/.ops/persona/` (override with `OPS_PERSONA_DIR`). Raw samples and provider keys are never written into project repositories.

## 1. Check readiness

Call `persona_status` (`ops-persona-read`). Verify:

- `ffmpeg.available` is `true` (if not, run `ops setup ops-persona` or install FFmpeg via `winget install Gyan.FFmpeg` / `brew install ffmpeg`).
- At least one voice provider (`ELEVENLABS_API_KEY` or `OPS_PERSONA_LOCAL_URL`) is configured.
- At least one avatar provider (`HEYGEN_API_KEY`, `TAVUS_API_KEY`, or `OPS_PERSONA_LOCAL_URL`) is configured.

Store API keys in environment variables or inject them blindly with `ops-bitwarden` (`bitwarden_inject_env`). Never paste keys into chat or commit them.

## 2. Record high-realism reference media

For maximum likeness and natural cadence:

- **Voice (ElevenLabs)**: Record 2–3 minutes of clean speech in a quiet room at a consistent mic distance for Instant Voice Cloning (`persona_enroll_voice`). For near-indistinguishable realism, train a Professional Voice Clone (30+ minutes) in ElevenLabs and bind its `voiceId` via `persona_profile_set`.
- **Avatar (HeyGen / Tavus)**: Record a ~2-minute front-facing 1080p video with even lighting, a neutral background, and natural pauses. Video-trained avatars preserve head tilts, blinking, and gestures far better than single-image animation. Bind the trained `avatarId` via `persona_profile_set` (`avatarType: "video"`), or use `persona_enroll_avatar` with a portrait photo for quick tests.

## 3. Enroll or bind a profile

Every enrollment or new profile requires `consentConfirmed: true` to record explicit subject consent:

- **Enroll from local files**: call `persona_enroll_voice` and `persona_enroll_avatar` (`ops-persona-write`).
- **Bind pre-trained IDs**: call `persona_profile_set` with `name`, `consentConfirmed: true`, `voiceProvider`, `voiceId`, `avatarProvider`, `avatarId`, `avatarMode: "talking_head"`, `avatarType: "video"`, `framing: "pip"`, and `background: "chroma"`.

## 4. Optional: self-hosted `local-http` backend

To avoid cloud billing or run 3D Gaussian Splatting (`mode: "3d"`), point `OPS_PERSONA_LOCAL_URL` to a local HTTP server (for example `http://127.0.0.1:8765`, backed by F5-TTS/Chatterbox for voice and LivePortrait/MuseTalk/GAGAvatar for video) implementing:

- `POST /voice/enroll` (multipart `name`, `files`) → `{ "voiceId": "..." }`
- `POST /voice/synthesize` (JSON `{ voiceId, text, modelId, speed }`) → `{ "audioBase64": "...", "durationMs": 4200, "wordTimings": [...] }`
- `POST /avatar/enroll` (multipart `name`, `mode`, `files`) → `{ "avatarId": "..." }`
- `POST /avatar/render` (multipart `avatarId`, `framing`, `background`, `audio`) → `{ "jobId": "..." }`
- `GET /avatar/jobs/:id` → `{ "status": "queued|running|done|failed", "videoBase64": "...", "durationMs": 4200 }`
