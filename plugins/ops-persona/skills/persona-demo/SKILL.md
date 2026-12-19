---
name: persona-demo
description: Direct and edit a chaptered product presentation using browser capture, voice synthesis, presenter cutouts, motion graphics, reaction clips, sound design and FFmpeg.
---
# Direct a presenter video

## Brief and identity

Call `persona_status` and `persona_profile_get`. Follow `persona-setup` for missing bindings. Treat profile direction as creative preferences only. Use any brief supplied by Marketing and ask only for missing decisions in one short exchange.

1. Who is watching, what should they learn or do, and where will this run?
2. How long should it be, including branding? Confirm any changes to tone, humor, presenter placement or closing promotion.

Use the selected profile on every `persona_compose` call. To establish a signature, render three short original options, let the owner choose, then persist `introPath`, `outroPath` and `direction` via `persona_profile_set`. Both cards need audio tracks. Use a quiet track for silent art. A reusable outro can point to one relevant library or a personal home page. Keep campaign-specific promotions in the last scene. Use `branding: false` for individual chapter previews. Use `clearBranding: true` on profile set to clear both paths.

## Story and capture

Open with a brief greeting and the viewer's problem. Show a concrete result early. Write short conversational lines. Where the brief allows it, aim dry humor at repetitive tasks. Leave space for the punch line. Verify product claims against the running application.

Plan one viewer question per chapter. Give the first scene of each chapter a descriptive `chapter`. Capture one screen clip per action using browser tools. Record the target rectangle divided by viewport width and height with a little padding. Keep the capture and output aspect ratios consistent. Review for sensitive data. Use `fullscreen-avatar` for personal commentary, `screen-only` for dense UI and `pip-bottom-left` or `pip-bottom-right` away from active controls.

Call `persona_speak` per scene. Keep the returned `audioPath` and `wordTimings`. For presenter scenes call `persona_render_avatar` with the audio and appropriate framing, then `persona_job_wait` for the resulting clip. Inspect a frame. Prefer transparent PiP, key actual green with `chromaKey: true`, or use `removeBackground: true` for an ordinary background with the local matting environment. This takes precedence over chroma keying. Explicitly set `chromaKey: false` to retain original colors on transparent clips. Avoid obstructing the UI even during zooms.

## Timed edits

Resolve each cue against the spoken word's scene-relative start time. Put cues in the scene's `cues` list. Each needs `kind`, `atMs` and `durationMs`. Keep visual cues separate and inside the scene. Up to 12 cues fit per scene. Prefer one clear movement per action.

- `focus` uses a normalized box and a smooth zoom. Start about 400 ms before the key phrase. Example: `{"kind":"focus","atMs":1200,"durationMs":2800,"x":0.6,"y":0.3,"width":0.25,"height":0.2,"zoom":1.4}`.
- `animation` cuts to an original local video at `path` for up to 30 seconds. Animate one workflow, such as a source document branching into three outputs. Use the actual product labels.
- `reaction` cuts to a muted original or cleared local meme video at `path` for at most two seconds. Use sparingly, usually once per presentation. Keep it away from important clicks, warnings and calls to action.
- `sound` mixes a local accent at `path` under the narration. Both video insert types ignore clip audio. Use a separate sound cue for an audible accent. Keep a source and permission record with project assets.

## Export and review

Pass ordered scenes with `id`, `layout`, `audioPath`, applicable `screenVideoPath` and `avatarVideoPath`, `wordTimings`, `chapter` and `cues` to `persona_compose`. Use `captionText` when alignment is unavailable. Omit `durationMs` to follow decoded audio. Explicit durations trim or pad to a frame boundary. Use even output dimensions. Two-pass program mastering targets −15 LUFS and −1.5 dBTP unless `masterAudio: false`.

Verify chapter boundaries, caption sync, loudness and continuous packet timestamps. Inspect representative frames and listen across cuts using video understanding when available. Check hair edges, PiP placement, joke timing, readable text, actual product behavior and the closing link. Revise affected scenes and recompose. Return the MP4, SRT, duration and chapter timestamps. Keep publication separate from production.
