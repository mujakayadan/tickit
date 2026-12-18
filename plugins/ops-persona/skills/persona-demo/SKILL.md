---
name: persona-demo
description: Produce a narrated presenter walkthrough video of a web application or product using browser capture, ops-persona voice synthesis, audio-driven avatar rendering, and FFmpeg compositing. Use when the user asks to walk through an app and create a demo video presented in their voice and likeness.
---
# Persona product demo workflow

Use this workflow to turn a live web application walkthrough into a presenter video with your cloned voice and visual avatar.

## 1. Preflight

1. Call `persona_status` and `persona_profile_get` (or `persona_profile_list`) to confirm `ffmpeg` is available and the target profile has both `voice` and `avatar` bound.
2. If setup is incomplete, follow the `persona-setup` skill first.

## 2. Build a segmented storyboard

Inspect the target application (routes, key user flows, value propositions) and draft a scene-by-scene storyboard before recording:

- **Intro scene** (`layout: "fullscreen-avatar"`): 10–15 seconds introducing the product.
- **Feature scenes** (`layout: "pip-bottom-right"` or `"pip-bottom-left"`): one scene per distinct screen or user action (10–25 seconds each), with `chromaKey: true` when the avatar uses a `#00FF00` background.
- **Outro scene** (`layout: "fullscreen-avatar"`): 5–10 seconds summarizing the call to action.

Keep scenes short and atomic: `ops-persona` caches both synthesized audio and rendered avatar clips by content hash, so revising one scene's script only re-renders that scene.

## 3. Capture per-scene screen recordings

Use the harness browser / Playwright tooling to walk through the application from start to finish, saving **one screen clip per feature scene** (rather than a single monolithic recording). Segmented clips let FFmpeg lock each scene's visual duration to its exact narration length without audio drift.

## 4. Synthesize speech and render avatar clips

For each scene in the storyboard:

1. Call `persona_speak` (`ops-persona-write`) with `profile` and the scene's narration text. Record the returned `audioPath`, `durationMs`, and `wordTimings`.
2. Call `persona_render_avatar` (`ops-persona-write`) with `profile`, `audioPath`, and the scene's `framing` (`"fullscreen"` for intro/outro, `"pip"` for walkthrough scenes).
3. Wait for all submitted render jobs via `persona_job_wait` (`ops-persona-read`) until each reaches `status: "done"` and populates `videoPath`.

## 5. Composite the final video

Call `persona_compose` (`ops-persona-write`) with the ordered `scenes` array (`id`, `layout`, `audioPath`, `screenVideoPath`, `avatarVideoPath`, `captionText`, `durationMs`, `chromaKey`) and `outputPath` ending in `.mp4`.

Return the final `.mp4` path, sidecar `.srt` caption path, scene count, and total duration.
