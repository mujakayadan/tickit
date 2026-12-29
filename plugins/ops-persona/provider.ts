import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  composeVideo,
  compressAvatarVideo,
  extractPortraitPng,
  extractVoiceAudio,
  hasFfmpeg,
  inspectSample,
  isVideoFile,
} from "./compositor/ffmpeg.ts";
import { chooseEncoder, encoderOption, motionCard } from "./compositor/local.ts";
import { subtitleTools } from "./compositor/subtitles.ts";
import { absPath, checkPath } from "./lib/core/paths.ts";
import {
  bool,
  int,
  list,
  obj,
  oneOf,
  type Schema,
  str,
  ToolError,
  tool,
} from "./lib/core/schema-helpers.ts";
import type { Provider, ProviderConfig, ShellRule } from "./lib/core/types.ts";
import { sanitizeProviderJobError } from "./providers/job-error.ts";
import { getAvatarProvider, getVoiceProvider, providerReadiness } from "./providers/registry.ts";
import type {
  AvatarBackground,
  AvatarFraming,
  AvatarJobResult,
  AvatarMode,
  AvatarProviderId,
  ComposeScene,
  JobRecord,
  PersonaProfile,
  SceneLayout,
  SynthesizeResult,
  VoiceProviderId,
} from "./types.ts";
import {
  assertProfileName,
  assetsDir,
  cacheEntryDir,
  computeCacheKey,
  deleteProfile,
  fileSha256,
  getJobRecord,
  getProfile,
  listProfiles,
  PROFILE_NAME_RE,
  readCacheMeta,
  saveJobRecord,
  saveProfile,
  vaultStats,
  writeCacheMeta,
} from "./vault.ts";

const VOICE_PROVIDERS = ["elevenlabs", "local-http"] as const;
const AVATAR_PROVIDERS = ["heygen", "tavus", "local-http"] as const;
const AVATAR_MODES = ["talking_head", "3d"] as const;
const AVATAR_FRAMINGS = ["pip", "fullscreen", "split"] as const;
const AVATAR_BACKGROUNDS = ["chroma", "transparent", "original"] as const;
const AVATAR_TYPES = ["video", "photo"] as const;
const SCENE_LAYOUTS = [
  "fullscreen-avatar",
  "pip-bottom-right",
  "pip-bottom-left",
  "screen-only",
] as const;

const PROFILE_NAME = str("Persona profile name (lowercase slug, e.g. 'default' or 'founder').", {
  pattern: PROFILE_NAME_RE.source,
});

const num = (
  description: string,
  extra?: { minimum?: number; maximum?: number },
): Schema<number, false> => ({
  type: "number",
  description,
  ...extra,
});

function scopePaths(paths: string[], pcfg: ProviderConfig): string | undefined {
  for (const p of paths) {
    try {
      checkPath(p, pcfg.scope.allowedRoots, "persona");
    } catch (err) {
      return (err as Error).message;
    }
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveRequestedProfile(args: {
  name?: string | undefined;
  profile?: string | undefined;
}): PersonaProfile {
  if (args.name && args.profile && args.name !== args.profile) {
    throw new ToolError("name and profile must match when both are provided");
  }
  const explicit = args.name ?? args.profile;
  if (explicit) {
    const found = getProfile(explicit);
    if (!found) throw new ToolError(`persona profile "${explicit}" not found`);
    return found;
  }
  const defaultProfile = getProfile("default");
  if (defaultProfile) return defaultProfile;
  const all = listProfiles();
  if (all.length === 1 && all[0]) return all[0];
  if (all.length === 0) {
    throw new ToolError('persona profile "default" not found (no profiles enrolled in vault)');
  }
  throw new ToolError(
    `persona profile "default" not found; specify one of: ${all.map((p) => p.name).join(", ")}`,
  );
}

export async function refreshJob(
  jobId: string,
  fetchImpl?: typeof fetch,
): Promise<AvatarJobResult> {
  const rec = getJobRecord(jobId);
  if (!rec) {
    throw new ToolError(`unknown persona jobId "${jobId}"`);
  }
  if (rec.status === "done" && rec.videoPath && existsSync(rec.videoPath)) {
    return {
      jobId: rec.jobId,
      provider: rec.provider,
      status: "done",
      videoPath: rec.videoPath,
      videoUrl: rec.videoUrl,
      durationMs: rec.durationMs,
      cached: true,
    };
  }
  const provider = getAvatarProvider(rec.provider, fetchImpl);
  const cacheVideoPath = join(cacheEntryDir(rec.cacheKey), "avatar.mp4");
  const live = await provider.getJob(rec.jobId, cacheVideoPath);
  const error =
    live.status === "failed"
      ? (sanitizeProviderJobError(live.error) ??
        (rec.status === "failed" ? sanitizeProviderJobError(rec.error) : undefined))
      : undefined;
  const updated: JobRecord = {
    ...rec,
    status: live.status,
    updatedAt: new Date().toISOString(),
    videoPath: live.videoPath ?? rec.videoPath,
    videoUrl: live.videoUrl ?? rec.videoUrl,
    durationMs: live.durationMs ?? rec.durationMs,
    error,
  };
  saveJobRecord(updated);
  if (live.status === "done" && live.videoPath) {
    writeCacheMeta(rec.cacheKey, {
      provider: rec.provider,
      jobId: rec.jobId,
      videoPath: live.videoPath,
      durationMs: live.durationMs,
      cachedAt: updated.updatedAt,
    });
  }
  const result: AvatarJobResult = {
    ...live,
    ...(error ? { error } : {}),
  };
  if (!error) delete result.error;
  return result;
}

const tools = [
  motionCard,
  ...subtitleTools,
  tool({
    name: "persona_status",
    title: "Persona provider and vault readiness",
    tier: "read",
    description:
      "Report local biometric vault path and counts, configured voice and avatar provider readiness (env var presence only, never secret values), and FFmpeg availability.",
    run: async () => ({
      encoder: hasFfmpeg() ? await chooseEncoder("auto") : null,
      vault: vaultStats(),
      ffmpeg: { available: hasFfmpeg() },
      providers: providerReadiness(),
    }),
  }),
  tool({
    name: "persona_profile_list",
    title: "List persona profiles",
    tier: "read",
    description:
      "List enrolled persona profiles in the local vault (~/.ops/persona/profiles) with their bound voice/avatar provider IDs.",
    run: () => ({ profiles: listProfiles() }),
  }),
  tool({
    name: "persona_profile_get",
    title: "Get persona profile",
    tier: "read",
    description:
      "Fetch one persona profile from the local vault. Defaults to 'default', or the sole enrolled profile when only one exists.",
    input: obj({
      name: PROFILE_NAME,
      profile: PROFILE_NAME,
    }),
    run: (a) => resolveRequestedProfile({ name: a.name, profile: a.profile }),
  }),
  tool({
    name: "persona_check_sample",
    title: "Inspect calibration audio or video sample",
    tier: "read",
    description:
      "Run FFmpeg volumedetect and stream inspection on a local calibration recording (.mp4/.mov/.wav/.mp3) to verify resolution, duration, and audio levels (catching silent/muted mics or clipping) before uploading to voice or avatar providers.",
    input: obj(
      {
        filePath: absPath("Absolute path to a local calibration audio or video file."),
      },
      ["filePath"],
    ),
    scope: (a, pcfg) => scopePaths([a.filePath], pcfg),
    run: (a, ctx) => {
      const checked = checkPath(a.filePath, ctx.provider.scope.allowedRoots, "persona");
      return inspectSample(checked);
    },
  }),
  tool({
    name: "persona_job_status",
    title: "Check avatar render job status",
    tier: "read",
    description:
      "Poll the avatar provider once for a submitted render job, update the local job record (preserving sanitized error details on failure), and download the finished MP4 into the local content-addressed cache when done.",
    input: obj(
      {
        jobId: str("Render job ID returned by persona_render_avatar.", {
          minLength: 1,
          maxLength: 160,
        }),
      },
      ["jobId"],
    ),
    run: (a) => refreshJob(a.jobId),
  }),
  tool({
    name: "persona_job_wait",
    title: "Wait for avatar render job",
    tier: "read",
    description:
      "Wait for an avatar render job to reach a terminal state (done or failed) by polling at intervalSec up to timeoutSec, downloading the completed video into cache or returning sanitized provider error details on failure.",
    input: obj(
      {
        jobId: str("Render job ID returned by persona_render_avatar.", {
          minLength: 1,
          maxLength: 160,
        }),
        intervalSec: int("Seconds between status polls (2 to 30, default 5).", {
          minimum: 2,
          maximum: 30,
          default: 5,
        }),
        timeoutSec: int("Maximum seconds to wait (10 to 600, default 300).", {
          minimum: 10,
          maximum: 600,
          default: 300,
        }),
      },
      ["jobId"],
    ),
    run: async (a) => {
      const intervalMs = (a.intervalSec ?? 5) * 1000;
      const deadline = Date.now() + (a.timeoutSec ?? 300) * 1000;
      while (true) {
        const res = await refreshJob(a.jobId);
        if (res.status === "done" || res.status === "failed") return res;
        if (Date.now() >= deadline) {
          return {
            ...res,
            timedOut: true,
          };
        }
        await sleep(Math.min(intervalMs, Math.max(200, deadline - Date.now())));
      }
    },
  }),
  tool({
    name: "persona_profile_set",
    title: "Create or update persona profile",
    tier: "write",
    description:
      "Create or update a local persona profile in ~/.ops/persona/profiles, binding pre-existing provider IDs (e.g. an ElevenLabs PVC voice_id or HeyGen Video Avatar ID) and recording explicit likeness consent.",
    input: obj(
      {
        name: PROFILE_NAME,
        introPath: absPath("Signature video with audio for this profile."),
        outroPath: absPath("End card with audio for this profile."),
        direction: str("Preferred audience, tone, pace, humor and editing style.", {
          maxLength: 1000,
        }),
        clearBranding: bool("Clear stored intro and outro before applying new paths.", false),
        consentConfirmed: bool(
          "Must be true to record that the speaker/subject explicitly consented to voice/likeness cloning.",
          false,
        ),
        voiceProvider: oneOf(VOICE_PROVIDERS, "Voice provider id."),
        voiceId: str("Provider voice ID (e.g. ElevenLabs voice_id).", {
          minLength: 1,
          maxLength: 160,
        }),
        voiceModelId: str("Optional TTS model ID (e.g. eleven_multilingual_v2).", {
          minLength: 1,
          maxLength: 120,
        }),
        avatarProvider: oneOf(AVATAR_PROVIDERS, "Avatar provider id."),
        avatarId: str("Provider avatar or replica ID.", {
          minLength: 1,
          maxLength: 160,
        }),
        avatarMode: oneOf(AVATAR_MODES, "Avatar mode: talking_head or 3d."),
        avatarType: oneOf(AVATAR_TYPES, "Avatar asset type: video (higher realism) or photo."),
        framing: oneOf(AVATAR_FRAMINGS, "Default avatar framing (pip, fullscreen, split)."),
        background: oneOf(
          AVATAR_BACKGROUNDS,
          "Default avatar background (chroma, transparent, original).",
        ),
      },
      ["name"],
    ),
    scope: (a, pcfg) =>
      scopePaths(
        [a.introPath, a.outroPath].filter((p): p is string => !!p),
        pcfg,
      ),
    summarize: (a) => `save persona profile "${a.name}" in local vault`,
    run: (a) => {
      const existing = getProfile(a.name);
      if (!existing && !a.consentConfirmed) {
        throw new ToolError(
          "creating a new persona profile requires consentConfirmed=true confirming explicit subject consent",
        );
      }
      const now = new Date().toISOString();
      const voice =
        a.voiceProvider && a.voiceId
          ? {
              provider: a.voiceProvider as VoiceProviderId,
              voiceId: a.voiceId,
              modelId: a.voiceModelId,
              samplePaths: existing?.voice?.samplePaths,
            }
          : existing?.voice;
      const avatar =
        a.avatarProvider && a.avatarId
          ? {
              provider: a.avatarProvider as AvatarProviderId,
              avatarId: a.avatarId,
              mode: (a.avatarMode ?? existing?.avatar?.mode ?? "talking_head") as AvatarMode,
              avatarType: a.avatarType ?? existing?.avatar?.avatarType ?? "video",
              framing: (a.framing ?? existing?.avatar?.framing ?? "pip") as AvatarFraming,
              background: (a.background ??
                existing?.avatar?.background ??
                "chroma") as AvatarBackground,
              samplePaths: existing?.avatar?.samplePaths,
            }
          : existing?.avatar;

      const profile: PersonaProfile = {
        name: assertProfileName(a.name),
        introPath: a.introPath ?? (a.clearBranding ? undefined : existing?.introPath),
        outroPath: a.outroPath ?? (a.clearBranding ? undefined : existing?.outroPath),
        direction: a.direction ?? existing?.direction,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        consentRecordedAt: a.consentConfirmed ? now : (existing?.consentRecordedAt ?? now),
        voice,
        avatar,
      };
      return saveProfile(profile);
    },
  }),
  tool({
    name: "persona_enroll_voice",
    title: "Enroll cloned voice from audio or video samples",
    tier: "write",
    description:
      "Upload local reference audio or video sample(s) to the selected VoiceProvider (elevenlabs or local-http), create a cloned voice, and bind it to the persona profile. Video files (.mp4/.mov/.mkv/.webm) are automatically checked for silent audio and extracted to 192 kbps mono MP3 via FFmpeg before upload. Requires explicit consentConfirmed=true and user approval.",
    input: obj(
      {
        profile: PROFILE_NAME,
        provider: oneOf(VOICE_PROVIDERS, "Voice provider (elevenlabs or local-http)."),
        samplePaths: list(
          absPath(
            "Absolute path to a local reference audio (.wav/.mp3/.m4a) or video (.mp4/.mov) file.",
          ),
          "Reference audio or video sample files.",
          {
            minItems: 1,
            maxItems: 10,
          },
        ),
        description: str("Optional voice description.", { maxLength: 300 }),
        consentConfirmed: bool(
          "Must be true to confirm explicit consent before uploading voice biometric samples.",
          false,
        ),
      },
      ["profile", "provider", "samplePaths", "consentConfirmed"],
    ),
    scope: (a, pcfg) => scopePaths(a.samplePaths, pcfg),
    summarize: (a) =>
      `upload ${a.samplePaths.length} voice sample(s) to ${a.provider} and bind to profile "${a.profile}"`,
    run: async (a, ctx) => {
      if (!a.consentConfirmed) {
        throw new ToolError(
          "voice enrollment requires consentConfirmed=true before uploading biometric audio",
        );
      }
      const checked = a.samplePaths.map((p) =>
        checkPath(p, ctx.provider.scope.allowedRoots, "persona"),
      );
      const uploadPaths: string[] = [];
      for (const p of checked) {
        if (hasFfmpeg()) {
          const check = await inspectSample(p);
          if (!check.ok) {
            const detail = check.issues
              .filter((i) => i.severity === "error")
              .map((i) => i.message)
              .join("; ");
            throw new ToolError(`sample failed quality pre-check (${p}): ${detail}`);
          }
        }
        if (isVideoFile(p)) {
          const hash = fileSha256(p).slice(0, 12);
          const mp3Path = join(assetsDir(), `${assertProfileName(a.profile)}-${hash}.mp3`);
          await extractVoiceAudio(p, mp3Path);
          uploadPaths.push(mp3Path);
        } else {
          uploadPaths.push(p);
        }
      }
      const voiceProvider = getVoiceProvider(a.provider as VoiceProviderId);
      const enrolled = await voiceProvider.enrollVoice({
        name: a.profile,
        samplePaths: uploadPaths,
        description: a.description,
      });
      const existing = getProfile(a.profile);
      const now = new Date().toISOString();
      const updated = saveProfile({
        name: assertProfileName(a.profile),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        consentRecordedAt: now,
        voice: {
          provider: enrolled.provider,
          voiceId: enrolled.voiceId,
          samplePaths: uploadPaths,
        },
        avatar: existing?.avatar,
      });
      return { enrolled, extractedAudioPaths: uploadPaths, profile: updated };
    },
  }),
  tool({
    name: "persona_enroll_avatar",
    title: "Enroll visual avatar from photo or video",
    tier: "write",
    description:
      "Upload local portrait image or reference video to the selected AvatarProvider (heygen, tavus, or local-http) in talking_head or 3d mode and bind it to the persona profile. Requires consentConfirmed=true and user approval.",
    input: obj(
      {
        profile: PROFILE_NAME,
        provider: oneOf(AVATAR_PROVIDERS, "Avatar provider (heygen, tavus, or local-http)."),
        mediaPaths: list(
          absPath("Absolute path to a local portrait photo or reference video."),
          "Reference photo/video files.",
          {
            minItems: 1,
            maxItems: 10,
          },
        ),
        mode: oneOf(AVATAR_MODES, "Avatar mode: talking_head (default) or 3d."),
        framing: oneOf(AVATAR_FRAMINGS, "Default framing (pip, fullscreen, split)."),
        background: oneOf(
          AVATAR_BACKGROUNDS,
          "Default background (chroma, transparent, original).",
        ),
        consentConfirmed: bool(
          "Must be true to confirm explicit consent before uploading likeness media.",
          false,
        ),
      },
      ["profile", "provider", "mediaPaths", "consentConfirmed"],
    ),
    scope: (a, pcfg) => scopePaths(a.mediaPaths, pcfg),
    summarize: (a) =>
      `upload ${a.mediaPaths.length} likeness file(s) to ${a.provider} (${a.mode ?? "talking_head"}) for profile "${a.profile}"`,
    run: async (a, ctx) => {
      if (!a.consentConfirmed) {
        throw new ToolError(
          "avatar enrollment requires consentConfirmed=true before uploading likeness media",
        );
      }
      const checked = a.mediaPaths.map((p) =>
        checkPath(p, ctx.provider.scope.allowedRoots, "persona"),
      );
      const AVATAR_COMPRESS_THRESHOLD = 45 * 1024 * 1024;
      const uploadMediaPaths: string[] = [];
      for (const p of checked) {
        if (a.provider === "heygen" && isVideoFile(p) && hasFfmpeg()) {
          const portrait = join(assetsDir(), `${assertProfileName(a.profile)}-portrait.png`);
          await extractPortraitPng(p, portrait);
          uploadMediaPaths.push(portrait);
        } else if (isVideoFile(p) && hasFfmpeg() && statSync(p).size > AVATAR_COMPRESS_THRESHOLD) {
          const compressed = join(
            assetsDir(),
            `${assertProfileName(a.profile)}-avatar-compressed.mp4`,
          );
          await compressAvatarVideo(p, compressed);
          uploadMediaPaths.push(compressed);
        } else {
          uploadMediaPaths.push(p);
        }
      }
      const mode = (a.mode ?? "talking_head") as AvatarMode;
      const avatarProvider = getAvatarProvider(a.provider as AvatarProviderId);
      const enrolled = await avatarProvider.enrollLikeness({
        name: a.profile,
        mediaPaths: uploadMediaPaths,
        mode,
      });
      const existing = getProfile(a.profile);
      const now = new Date().toISOString();
      const updated = saveProfile({
        name: assertProfileName(a.profile),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        consentRecordedAt: now,
        voice: existing?.voice,
        avatar: {
          provider: enrolled.provider,
          avatarId: enrolled.avatarId,
          mode: enrolled.mode,
          avatarType: checked[0]?.match(/\.(png|jpe?g|webp)$/i) ? "photo" : "video",
          framing: (a.framing ?? "pip") as AvatarFraming,
          background: (a.background ?? "chroma") as AvatarBackground,
          samplePaths: checked,
        },
      });
      return { enrolled, profile: updated };
    },
  }),
  tool({
    name: "persona_speak",
    title: "Synthesize speech with cloned voice",
    tier: "write",
    description:
      "Synthesize narration audio with word-level timestamps using the persona profile's bound VoiceProvider. Results are content-address cached by (provider, voiceId, modelId, speed, text) so unchanged scenes are not re-billed.",
    input: obj(
      {
        profile: PROFILE_NAME,
        text: str("Narration script text to speak.", { minLength: 1, maxLength: 5000 }),
        speed: num("Optional speech rate multiplier (0.7 to 1.3).", {
          minimum: 0.7,
          maximum: 1.3,
        }),
        stability: num("Optional ElevenLabs voice stability (0 to 1; lower = more expressive).", {
          minimum: 0,
          maximum: 1,
        }),
        similarityBoost: num(
          "Optional ElevenLabs similarity_boost (0 to 1; higher = closer to original voice/accent).",
          {
            minimum: 0,
            maximum: 1,
          },
        ),
        style: num("Optional ElevenLabs style exaggeration (0 to 1).", {
          minimum: 0,
          maximum: 1,
        }),
        useSpeakerBoost: bool("Optional ElevenLabs speaker boost for clarity.", true),
        modelId: str("Optional TTS model override.", { minLength: 1, maxLength: 120 }),
        bypassCache: bool("Force fresh synthesis instead of reading the content cache.", false),
      },
      ["profile", "text"],
    ),
    summarize: (a) => `synthesize ${a.text.length} chars of speech for profile "${a.profile}"`,
    run: async (a): Promise<SynthesizeResult> => {
      const profile = getProfile(a.profile);
      if (!profile?.voice) {
        throw new ToolError(
          `persona profile "${a.profile}" has no enrolled voice; run persona_enroll_voice or persona_profile_set first`,
        );
      }
      const modelId = a.modelId ?? profile.voice.modelId ?? "eleven_multilingual_v2";
      const cacheKey = computeCacheKey({
        kind: "voice",
        provider: profile.voice.provider,
        voiceId: profile.voice.voiceId,
        modelId,
        speed: a.speed ?? 1,
        stability: a.stability ?? null,
        similarityBoost: a.similarityBoost ?? null,
        style: a.style ?? null,
        useSpeakerBoost: a.useSpeakerBoost ?? null,
        text: a.text,
      });

      if (!a.bypassCache) {
        const hit = readCacheMeta<Omit<SynthesizeResult, "cached" | "cacheKey">>(cacheKey);
        if (hit && existsSync(hit.audioPath)) {
          return { ...hit, cached: true, cacheKey };
        }
      }

      const provider = getVoiceProvider(profile.voice.provider);
      const audioPath = join(cacheEntryDir(cacheKey), "speech.mp3");
      const synth = await provider.synthesize({
        voiceId: profile.voice.voiceId,
        text: a.text,
        modelId,
        speed: a.speed,
        stability: a.stability,
        similarityBoost: a.similarityBoost,
        style: a.style,
        useSpeakerBoost: a.useSpeakerBoost,
        outputPath: audioPath,
      });
      writeCacheMeta(cacheKey, synth);
      return { ...synth, cached: false, cacheKey };
    },
  }),
  tool({
    name: "persona_render_avatar",
    title: "Render audio-driven avatar video clip",
    tier: "write",
    description:
      "Submit an async audio-driven avatar video render job using the profile's bound AvatarProvider and a synthesized narration audio file. Content-addressed cached by (provider, avatarId, framing, background, audioSha256). Follow with persona_job_wait.",
    input: obj(
      {
        profile: PROFILE_NAME,
        audioPath: absPath("Absolute path to narration audio (.mp3/.wav) from persona_speak."),
        framing: oneOf(AVATAR_FRAMINGS, "Framing override (pip, fullscreen, split)."),
        background: oneOf(
          AVATAR_BACKGROUNDS,
          "Background override (chroma, transparent, original).",
        ),
        width: int("Optional output width in pixels (256 to 3840).", {
          minimum: 256,
          maximum: 3840,
        }),
        height: int("Optional output height in pixels (256 to 2160).", {
          minimum: 256,
          maximum: 2160,
        }),
        bypassCache: bool(
          "Force a new provider render job instead of using a cached video.",
          false,
        ),
      },
      ["profile", "audioPath"],
    ),
    scope: (a, pcfg) => scopePaths([a.audioPath], pcfg),
    summarize: (a) => `render avatar clip for profile "${a.profile}" from ${basename(a.audioPath)}`,
    run: async (a, ctx): Promise<AvatarJobResult> => {
      const checkedAudio = checkPath(a.audioPath, ctx.provider.scope.allowedRoots, "persona");
      const profile = getProfile(a.profile);
      if (!profile?.avatar) {
        throw new ToolError(
          `persona profile "${a.profile}" has no enrolled avatar; run persona_enroll_avatar or persona_profile_set first`,
        );
      }
      const framing = (a.framing ?? profile.avatar.framing) as AvatarFraming;
      const background = (a.background ?? profile.avatar.background) as AvatarBackground;
      const audioHash = fileSha256(checkedAudio);
      const cacheKey = computeCacheKey({
        kind: "avatar",
        provider: profile.avatar.provider,
        avatarId: profile.avatar.avatarId,
        avatarType: profile.avatar.avatarType ?? "video",
        framing,
        background,
        width: a.width ?? null,
        height: a.height ?? null,
        audioHash,
      });

      if (!a.bypassCache) {
        const hit = readCacheMeta<{
          jobId: string;
          provider: AvatarProviderId;
          videoPath: string;
          durationMs?: number;
        }>(cacheKey);
        if (hit && existsSync(hit.videoPath)) {
          return {
            jobId: hit.jobId,
            provider: hit.provider,
            status: "done",
            videoPath: hit.videoPath,
            durationMs: hit.durationMs,
            cached: true,
          };
        }
      }

      const provider = getAvatarProvider(profile.avatar.provider);
      const { jobId } = await provider.submitRender({
        avatarId: profile.avatar.avatarId,
        audioPath: checkedAudio,
        framing,
        background,
        avatarType: profile.avatar.avatarType,
        width: a.width,
        height: a.height,
      });
      const now = new Date().toISOString();
      saveJobRecord({
        jobId,
        provider: profile.avatar.provider,
        profile: profile.name,
        cacheKey,
        status: "queued",
        createdAt: now,
        updatedAt: now,
      });
      return {
        jobId,
        provider: profile.avatar.provider,
        status: "queued",
        cached: false,
      };
    },
  }),
  tool({
    name: "persona_compose",
    title: "Composite scenes into presenter video",
    tier: "write",
    description:
      "Render a chaptered MP4 and aligned SRT from narration and screen or presenter clips. Supports profile branding, local presenter matting, focus, animation, reaction and sound cues, and two-pass audio mastering.",
    input: obj(
      {
        profile: PROFILE_NAME,
        encoder: encoderOption,
        branding: bool("Apply this profile's intro and outro.", true),
        masterAudio: bool(
          "Normalize the complete program to -15 LUFS with a -1.5 dBTP ceiling.",
          true,
        ),
        outputPath: absPath("Absolute output path ending in .mp4."),
        scenes: list(
          obj(
            {
              id: str("Scene identifier.", { minLength: 1, maxLength: 80 }),
              layout: oneOf(
                SCENE_LAYOUTS,
                "Scene layout: fullscreen-avatar, pip-bottom-right, pip-bottom-left, or screen-only.",
              ),
              audioPath: absPath("Absolute path to narration audio for this scene."),
              screenVideoPath: absPath("Absolute path to screen recording clip for this scene."),
              avatarVideoPath: absPath("Absolute path to avatar video clip for this scene."),
              chapter: str("Start an embedded chapter.", {
                minLength: 1,
                maxLength: 100,
                pattern: "^[^\\x00-\\x1f]+$",
              }),
              wordTimings: list(
                obj(
                  {
                    word: str("Spoken word.", { minLength: 1, maxLength: 128 }),
                    startMs: int("Start.", { minimum: 0 }),
                    endMs: int("End.", { minimum: 1 }),
                  },
                  ["word", "startMs", "endMs"],
                ),
                "Scene-relative alignment from persona_speak.",
                { maxItems: 2000 },
              ),
              cues: list(
                obj(
                  {
                    kind: oneOf(
                      ["focus", "reaction", "animation", "sound"],
                      "Zoom to a box, cut to a muted clip, or mix an accent.",
                    ),
                    atMs: int("Offset from scene start in milliseconds.", {
                      minimum: 0,
                      maximum: 600000,
                    }),
                    durationMs: int("Length in milliseconds.", { minimum: 80, maximum: 30000 }),
                    path: absPath("Local clip or sound file. Omit for focus."),
                    x: num("Left fraction.", { minimum: 0, maximum: 1 }),
                    y: num("Top fraction.", { minimum: 0, maximum: 1 }),
                    width: num("Box width fraction.", { minimum: 0.01, maximum: 1 }),
                    height: num("Box height fraction.", { minimum: 0.01, maximum: 1 }),
                    zoom: num("Magnification.", { minimum: 1, maximum: 2 }),
                  },
                  ["kind", "atMs", "durationMs"],
                ),
                "Timed edit decisions.",
                { maxItems: 12 },
              ),
              captionText: str("Optional subtitle text for this scene.", { maxLength: 2000 }),
              durationMs: int(
                "Optional duration in ms. Trims or pads narration and visuals. Defaults to decoded audio length.",
                {
                  minimum: 200,
                  maximum: 600_000,
                },
              ),
              removeBackground: bool(
                "Segment an ordinary presenter background locally for PiP. Requires the optional matting environment.",
                false,
              ),
              chromaKey: bool(
                "Key out green-screen PiP. Defaults to the profile background setting.",
              ),
            },
            ["id", "layout", "audioPath"],
          ),
          "Ordered storyboard scenes.",
          { minItems: 1, maxItems: 60 },
        ),
        width: int("Output video width (640 to 3840, default 1920).", {
          minimum: 640,
          maximum: 3840,
          default: 1920,
        }),
        height: int("Output video height (360 to 2160, default 1080).", {
          minimum: 360,
          maximum: 2160,
          default: 1080,
        }),
        fps: int("Output frame rate (24 to 60, default 30).", {
          minimum: 24,
          maximum: 60,
          default: 30,
        }),
        pipWidth: int("Picture-in-picture avatar width in pixels (160 to 960, default 360).", {
          minimum: 160,
          maximum: 960,
          default: 360,
        }),
        overwrite: bool("Overwrite outputPath if it already exists.", false),
      },
      ["outputPath", "scenes"],
    ),
    scope: (a, pcfg) => {
      const paths = [a.outputPath, a.outputPath.replace(/\.mp4$/i, ".srt")];
      for (const s of a.scenes) {
        paths.push(s.audioPath);
        for (const cue of s.cues ?? []) if (cue.path) paths.push(cue.path);
        if (s.screenVideoPath) paths.push(s.screenVideoPath);
        if (s.avatarVideoPath) paths.push(s.avatarVideoPath);
      }
      return scopePaths(paths, pcfg);
    },
    summarize: (a) =>
      `composite ${a.scenes.length} scene(s) into ${basename(a.outputPath)} via FFmpeg`,
    run: (a, ctx) => {
      const outputPath = checkPath(a.outputPath, ctx.provider.scope.allowedRoots, "persona");
      const profile = a.profile ? getProfile(a.profile) : null;
      if (a.profile && !profile) throw new ToolError("Unknown presenter profile");
      const checked = (path: string) => checkPath(path, ctx.provider.scope.allowedRoots, "persona");
      const scenes: ComposeScene[] = a.scenes.map((s) => ({
        id: s.id,
        layout: s.layout as SceneLayout,
        audioPath: checked(s.audioPath),
        screenVideoPath: s.screenVideoPath ? checked(s.screenVideoPath) : undefined,
        avatarVideoPath: s.avatarVideoPath ? checked(s.avatarVideoPath) : undefined,
        captionText: s.captionText,
        durationMs: s.durationMs,
        removeBackground: s.removeBackground,
        chromaKey: s.chromaKey ?? profile?.avatar?.background === "chroma",
        chapter: s.chapter,
        wordTimings: s.wordTimings,
        cues: s.cues?.map((cue) => (cue.path ? { ...cue, path: checked(cue.path) } : cue)),
      }));
      const card = (id: string, path: string): ComposeScene => ({
        id,
        layout: "screen-only",
        screenVideoPath: checked(path),
        audioPath: checked(path),
      });
      if (a.branding && profile?.introPath) scenes.unshift(card("intro", profile.introPath));
      if (a.branding && profile?.outroPath) scenes.push(card("outro", profile.outroPath));
      return composeVideo({
        encoder: a.encoder,
        masterAudio: a.masterAudio,
        outputPath,
        scenes,
        width: a.width,
        height: a.height,
        fps: a.fps,
        pipWidth: a.pipWidth,
        overwrite: a.overwrite,
      });
    },
  }),
  tool({
    name: "persona_profile_delete",
    title: "Delete persona profile",
    tier: "privileged",
    description:
      "Delete a local persona profile from ~/.ops/persona/profiles. Requires privileged mode and typed confirmation.",
    input: obj({ name: PROFILE_NAME }, ["name"]),
    confirm: (a) => `delete-persona:${a.name}`,
    confirmHint: "delete-persona:<profile-name>",
    summarize: (a) => `DELETE local persona profile "${a.name}"`,
    run: (a) => {
      const deleted = deleteProfile(a.name);
      if (!deleted) throw new ToolError(`persona profile "${a.name}" not found`);
      return { deleted: a.name };
    },
  }),
];

const shellRules: ShellRule[] = [
  {
    id: "persona-use-mcp",
    decision: "ask",
    re: /\b(?:curl(?:\.exe)?|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b[^;&|\n]*https?:\/\/(?:api\.elevenlabs\.io|(?:api|upload)\.heygen\.com|tavusapi\.com)\b/i,
    reason:
      "Direct calls to ElevenLabs, HeyGen, or Tavus bypass consent gates and content-hash caching. Use ops-persona MCP tools instead.",
  },
];

const provider: Provider = {
  id: "persona",
  displayName: "Persona",
  version: "1.0.0",
  bin: "node",
  requires: ["ffmpeg"],
  setup: [
    {
      bin: "ffmpeg",
      winget: "Gyan.FFmpeg",
      brew: "ffmpeg",
      docs: "https://ffmpeg.org/download.html",
    },
  ],
  onboarding: {
    status: "persona_status",
    skill: "persona-setup",
  },
  baseEnv: { NO_COLOR: "1" },
  instructions: {
    read: "Inspect local persona profiles, provider readiness (ElevenLabs, HeyGen, Tavus, local-http), FFmpeg availability, and avatar render job status without exposing secrets.",
    write:
      "Enroll voice/likeness (explicit consent required), synthesize speech with word timings, submit audio-driven avatar renders (cached by content hash), and composite storyboard demo videos via FFmpeg. Every call requires user approval.",
  },
  tools,
  shellRules,
};

export default provider;
