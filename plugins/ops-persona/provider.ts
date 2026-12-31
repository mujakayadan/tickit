import { existsSync, readFileSync, statSync } from "node:fs";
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
import {
  applyStylePatch,
  assessSampleAuthenticity,
  buildStyleCard,
  checkDraftStyle,
  DEFAULT_MIN_HUMAN_SCORE,
  enrollStyleSamples,
  type StyleSampleInput,
  summarizeStyleProfile,
} from "./style.ts";
import {
  type AvatarBackground,
  type AvatarFraming,
  type AvatarJobResult,
  type AvatarMode,
  type AvatarProviderId,
  type ComposeScene,
  type JobRecord,
  type PersonaProfile,
  type PersonaStyleProfile,
  type SceneLayout,
  STYLE_REGISTERS,
  type StyleRegister,
  type SynthesizeResult,
  type VoiceProviderId,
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
  getStyleProfile,
  listProfiles,
  PROFILE_NAME_RE,
  readCacheMeta,
  saveJobRecord,
  saveProfile,
  saveStyleProfile,
  stylesDir,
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

const MAX_STYLE_FILE_BYTES = 512 * 1024;
const STYLE_REGISTER_OPT = oneOf(
  STYLE_REGISTERS,
  "Target communication register (general, chat, email, technical-review, academic-essay, spoken-narration).",
);
const STYLE_LANGUAGE_OPT = str("Optional ISO 639-1 language code (e.g. 'en' or 'tr').", {
  pattern: "^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$",
});

function resolveOptionalStyleProfile(profileArg?: string | undefined): {
  styleProfile: PersonaStyleProfile | null;
  personaProfile: PersonaProfile | null;
} {
  if (profileArg) {
    const styleProfile = getStyleProfile(profileArg);
    const personaProfile = getProfile(profileArg);
    if (!styleProfile && !personaProfile) {
      throw new ToolError(`persona profile "${profileArg}" not found`);
    }
    return { styleProfile, personaProfile };
  }
  const defaultStyle = getStyleProfile("default");
  const defaultPersona = getProfile("default");
  if (defaultStyle || defaultPersona) {
    return { styleProfile: defaultStyle, personaProfile: defaultPersona };
  }
  const all = listProfiles();
  if (all.length === 1 && all[0]) {
    return {
      styleProfile: getStyleProfile(all[0].name),
      personaProfile: all[0],
    };
  }
  return { styleProfile: null, personaProfile: null };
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
        style: existing?.style,
      };
      return saveProfile(profile);
    },
  }),
  tool({
    name: "persona_style_get",
    title: "Get author linguistic style card",
    tier: "read",
    description:
      "Return a token-budgeted author voice and register conditioning card (stylometric cadence targets, punctuation/casing signature, positive/negative lexicon, and sanitized exemplars) so messages, emails, reviews, scripts, and prose written on the user's behalf match their authentic writing style.",
    input: obj({
      profile: PROFILE_NAME,
      register: STYLE_REGISTER_OPT,
      language: STYLE_LANGUAGE_OPT,
      maxChars: int(
        "Maximum characters in the returned conditioning card (400 to 6000, default 2400).",
        {
          minimum: 400,
          maximum: 6000,
          default: 2400,
        },
      ),
      includeFullProfile: bool(
        "Include the full stored style profile JSON alongside the card.",
        false,
      ),
    }),
    run: (a) => {
      const register = (a.register ?? "general") as StyleRegister;
      const { styleProfile, personaProfile } = resolveOptionalStyleProfile(a.profile);
      if (!styleProfile) {
        const directionHint = personaProfile?.direction
          ? ` Direction: ${personaProfile.direction}`
          : "";
        return {
          enrolled: false,
          profile: personaProfile?.name ?? null,
          stylesDir: stylesDir(),
          register,
          language: a.language ?? "en",
          card: `# Author Voice Card (unenrolled · register=${register})\nNo linguistic style corpus is enrolled yet.${directionHint}\nAvoid generic AI clichés ("I hope this email finds you well", "delve", "tapestry", "it's worth noting", bold-headed listicles, and heavy unspaced em-dashes). Enroll authentic user-authored texts via persona_style_enroll.`,
          exemplars: [],
        };
      }
      const compiled = buildStyleCard({
        styleProfile,
        personaProfile,
        register,
        language: a.language,
        maxChars: a.maxChars,
      });
      return {
        enrolled: true,
        profile: styleProfile.profile,
        register: compiled.register,
        language: compiled.language,
        card: compiled.card,
        targetMetrics: compiled.targetMetrics,
        exemplars: compiled.exemplars,
        enrollmentStats: styleProfile.enrollmentStats,
        ...(a.includeFullProfile ? { styleProfile } : {}),
      };
    },
  }),
  tool({
    name: "persona_style_check",
    title: "Check draft alignment or screen text for AI contamination",
    tier: "read",
    description:
      "Evaluate a draft written on the user's behalf against their enrolled register style profile (flagging banned phrases, RLHF clichés, em-dash/listicle artifacts, and sentence-length or burstiness drift), or screen historical candidate samples for AI contamination before enrollment.",
    input: obj(
      {
        text: str("Draft text or candidate historical sample to evaluate.", {
          minLength: 1,
          maxLength: 20000,
        }),
        profile: PROFILE_NAME,
        register: STYLE_REGISTER_OPT,
        language: STYLE_LANGUAGE_OPT,
        authenticityOnly: bool(
          "Only run the AI-contamination / human-authenticity detector without requiring an enrolled profile.",
          false,
        ),
        minHumanScore: num("Minimum human authenticity threshold (0 to 1, default 0.65).", {
          minimum: 0,
          maximum: 1,
        }),
      },
      ["text"],
    ),
    run: (a) => {
      const register = (a.register ?? "general") as StyleRegister;
      if (a.authenticityOnly) {
        const { styleProfile } = resolveOptionalStyleProfile(a.profile);
        const anchorMetrics =
          styleProfile?.registers[register]?.metrics ?? styleProfile?.backboneMetrics;
        return {
          register,
          authenticity: assessSampleAuthenticity(a.text, {
            register,
            anchorMetrics,
            minHumanScore: a.minHumanScore,
          }),
        };
      }
      const { styleProfile } = resolveOptionalStyleProfile(a.profile);
      return checkDraftStyle({
        text: a.text,
        styleProfile,
        register,
        language: a.language,
      });
    },
  }),
  tool({
    name: "persona_style_enroll",
    title: "Enroll author writing style from authentic samples",
    tier: "write",
    description:
      "Extract and update a multi-register linguistic style profile in ~/.ops/persona/styles/<profile>.json from user-authored writing samples (inline text or local files). Automatically screens every sample for AI generation/polishing and excludes suspected AI-contaminated texts below minHumanScore, strips quoted replies and fenced code, and scrubs secrets/PII. Requires consentConfirmed=true.",
    input: obj(
      {
        profile: PROFILE_NAME,
        samples: list(
          obj({
            text: str("User-authored sample text (omit when path is provided).", {
              minLength: 1,
              maxLength: 30000,
            }),
            path: absPath("Optional local UTF-8 text/Markdown/LaTeX file authored by the user."),
            register: STYLE_REGISTER_OPT,
            language: STYLE_LANGUAGE_OPT,
            intent: str(
              "Optional brief neutral summary of what the sample communicates (for intent -> phrasing conditioning).",
              { maxLength: 200 },
            ),
            createdAt: str(
              "Optional ISO-8601 authoring timestamp (pre-2022-11-30 samples receive an organic anchor boost).",
              { maxLength: 40 },
            ),
            trustedHuman: bool(
              "Set true only when the user explicitly verified this specific sample was written 100% manually without AI.",
              false,
            ),
            sourceLabel: str(
              "Optional short provenance label (e.g. 'github-pr-312' or 'sent-mail-1').",
              {
                maxLength: 120,
              },
            ),
          }),
          "Candidate user-authored writing samples.",
          { minItems: 1, maxItems: 100 },
        ),
        minHumanScore: num(
          `Minimum human authenticity score (0 to 1, default ${DEFAULT_MIN_HUMAN_SCORE}) required to accept a sample into the style profile.`,
          { minimum: 0, maximum: 1 },
        ),
        mode: oneOf(
          ["merge", "replace"],
          "Merge into existing style metrics/exemplars (default) or replace enrolled corpus metrics.",
        ),
        consentConfirmed: bool(
          "Must be true to confirm explicit user consent to model their personal writing style.",
          false,
        ),
      },
      ["samples", "consentConfirmed"],
    ),
    scope: (a, pcfg) =>
      scopePaths(
        a.samples.map((s) => s.path).filter((p): p is string => !!p),
        pcfg,
      ),
    summarize: (a) =>
      `enroll ${a.samples.length} writing sample(s) into persona style "${a.profile ?? "default"}" (${a.mode ?? "merge"})`,
    run: (a, ctx) => {
      if (!a.consentConfirmed) {
        throw new ToolError(
          "linguistic style enrollment requires consentConfirmed=true confirming explicit author consent",
        );
      }
      const profileName = assertProfileName(a.profile ?? "default");
      const resolvedSamples: StyleSampleInput[] = a.samples.map((s, idx) => {
        if (!s.text && !s.path) {
          throw new ToolError(`samples[${idx}] must provide either text or path`);
        }
        let rawText = s.text ?? "";
        let label = s.sourceLabel;
        if (s.path) {
          const checked = checkPath(s.path, ctx.provider.scope.allowedRoots, "persona");
          if (!existsSync(checked)) {
            throw new ToolError(`style sample file not found: ${checked}`);
          }
          const st = statSync(checked);
          if (!st.isFile()) {
            throw new ToolError(`style sample path is not a file: ${checked}`);
          }
          if (st.size > MAX_STYLE_FILE_BYTES) {
            throw new ToolError(`style sample file exceeds 512 KB limit: ${checked}`);
          }
          rawText = readFileSync(checked, "utf8");
          label = label ?? basename(checked);
        }
        return {
          text: rawText,
          register: (s.register ?? "general") as StyleRegister,
          language: s.language,
          intent: s.intent,
          createdAt: s.createdAt,
          trustedHuman: s.trustedHuman,
          sourceLabel: label,
        };
      });

      const existingStyle = getStyleProfile(profileName);
      const now = new Date().toISOString();
      const enrolled = enrollStyleSamples({
        profile: profileName,
        existing: existingStyle,
        samples: resolvedSamples,
        minHumanScore: a.minHumanScore,
        mode: a.mode,
        now,
      });
      saveStyleProfile(enrolled.styleProfile);

      const existingProfile = getProfile(profileName);
      const updatedProfile = saveProfile({
        name: profileName,
        introPath: existingProfile?.introPath,
        outroPath: existingProfile?.outroPath,
        direction: existingProfile?.direction,
        createdAt: existingProfile?.createdAt ?? now,
        updatedAt: now,
        consentRecordedAt: now,
        voice: existingProfile?.voice,
        avatar: existingProfile?.avatar,
        style: enrolled.summary,
      });

      return {
        profile: updatedProfile,
        styleSummary: enrolled.summary,
        audit: enrolled.audit,
      };
    },
  }),
  tool({
    name: "persona_style_set",
    title: "Configure explicit author style directives and lexicon",
    tier: "write",
    description:
      "Set or refine explicit linguistic style directives, preferred transitions, banned phrases/clichés, register-specific openings/sign-offs, and sanitized contrastive exemplars in ~/.ops/persona/styles/<profile>.json.",
    input: obj({
      profile: PROFILE_NAME,
      summaryDirection: str("Concise overall authorial voice summary.", { maxLength: 600 }),
      directives: list(
        str("Concrete writing rule in imperative voice.", { minLength: 1, maxLength: 240 }),
        "Global authorial writing directives.",
        { maxItems: 30 },
      ),
      preferredPhrases: list(
        str("Characteristic transition, idiom, or phrasing.", { minLength: 1, maxLength: 120 }),
        "Preferred phrases.",
        { maxItems: 40 },
      ),
      bannedPhrases: list(
        str("Word, cliché, or construction never to use in the user's voice.", {
          minLength: 1,
          maxLength: 120,
        }),
        "Banned phrases.",
        { maxItems: 60 },
      ),
      register: STYLE_REGISTER_OPT,
      registerDirectives: list(
        str("Register-specific rule.", { minLength: 1, maxLength: 240 }),
        "Directives scoped to the selected register.",
        { maxItems: 20 },
      ),
      greetings: list(
        str("Typical opening / salutation for this register (e.g. 'Hi <Name>,').", {
          minLength: 1,
          maxLength: 80,
        }),
        "Register greetings.",
        { maxItems: 10 },
      ),
      signOffs: list(
        str("Typical sign-off for this register (e.g. 'Best,').", { minLength: 1, maxLength: 80 }),
        "Register sign-offs.",
        { maxItems: 10 },
      ),
      exemplars: list(
        obj(
          {
            register: STYLE_REGISTER_OPT,
            language: STYLE_LANGUAGE_OPT,
            intent: str("Optional neutral intent summary.", { maxLength: 200 }),
            text: str("Short authentic user phrasing (no secrets).", {
              minLength: 1,
              maxLength: 500,
            }),
          },
          ["text"],
        ),
        "Explicit verified author exemplars.",
        { maxItems: 20 },
      ),
      replaceLists: bool(
        "Replace existing directive/phrase/exemplar lists instead of merging.",
        false,
      ),
      consentConfirmed: bool(
        "Required (true) when creating a new persona profile that does not yet exist.",
        false,
      ),
    }),
    summarize: (a) =>
      `update persona linguistic style rules for "${a.profile ?? "default"}"${a.register ? ` (${a.register})` : ""}`,
    run: (a) => {
      const profileName = assertProfileName(a.profile ?? "default");
      const existingProfile = getProfile(profileName);
      const existingStyle = getStyleProfile(profileName);
      if ((!existingProfile || !existingStyle) && !a.consentConfirmed) {
        throw new ToolError(
          "creating a new persona style profile requires consentConfirmed=true confirming explicit subject consent",
        );
      }
      const now = new Date().toISOString();
      const nextStyle = applyStylePatch(
        profileName,
        existingStyle,
        {
          summaryDirection: a.summaryDirection,
          directives: a.directives,
          preferredPhrases: a.preferredPhrases,
          bannedPhrases: a.bannedPhrases,
          register: a.register as StyleRegister | undefined,
          registerDirectives: a.registerDirectives,
          greetings: a.greetings,
          signOffs: a.signOffs,
          exemplars: a.exemplars as
            | {
                register?: StyleRegister | undefined;
                language?: string | undefined;
                intent?: string | undefined;
                text: string;
              }[]
            | undefined,
          replaceLists: a.replaceLists,
        },
        now,
      );
      saveStyleProfile(nextStyle);
      const summary = summarizeStyleProfile(nextStyle);
      const updatedProfile = saveProfile({
        name: profileName,
        introPath: existingProfile?.introPath,
        outroPath: existingProfile?.outroPath,
        direction: existingProfile?.direction ?? a.summaryDirection,
        createdAt: existingProfile?.createdAt ?? now,
        updatedAt: now,
        consentRecordedAt: a.consentConfirmed
          ? now
          : (existingProfile?.consentRecordedAt ?? existingStyle?.consentRecordedAt ?? now),
        voice: existingProfile?.voice,
        avatar: existingProfile?.avatar,
        style: summary,
      });
      return {
        profile: updatedProfile,
        styleSummary: summary,
        styleProfile: nextStyle,
      };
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
        introPath: existing?.introPath,
        outroPath: existing?.outroPath,
        direction: existing?.direction,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        consentRecordedAt: now,
        voice: {
          provider: enrolled.provider,
          voiceId: enrolled.voiceId,
          samplePaths: uploadPaths,
        },
        avatar: existing?.avatar,
        style: existing?.style,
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
        introPath: existing?.introPath,
        outroPath: existing?.outroPath,
        direction: existing?.direction,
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
        style: existing?.style,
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
    read: "Inspect local persona profiles, linguistic author style cards and draft alignment/AI-contamination checks, provider readiness (ElevenLabs, HeyGen, Tavus, local-http), FFmpeg availability, and avatar render job status without exposing secrets.",
    write:
      "Enroll voice, likeness, and authentic linguistic writing style (explicit consent required, with automatic AI-contamination filtering), configure author style directives, synthesize speech with word timings, submit audio-driven avatar renders (cached by content hash), and composite storyboard demo videos via FFmpeg. Every call requires user approval.",
  },
  tools,
  shellRules,
};

export default provider;
