import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { type PersonaEnvOptions, resolvePersonaEnv } from "../env.ts";
import { ToolError } from "../lib/core/schema-helpers.ts";
import type {
  SynthesizeRequest,
  SynthesizeResult,
  VoiceEnrollRequest,
  VoiceEnrollResult,
  VoiceProvider,
  WordTiming,
} from "../types.ts";
import { MAX_UPLOAD_BYTES } from "../vault.ts";

const DEFAULT_BASE_URL = "https://api.elevenlabs.io/v1";
const DEFAULT_MODEL_ID = "eleven_multilingual_v2";
const REQUEST_TIMEOUT_MS = 60_000;

interface AlignmentPayload {
  characters?: string[];
  character_start_times_seconds?: number[];
  character_end_times_seconds?: number[];
}

interface ElevenLabsTimestampResponse {
  audio_base64?: string;
  alignment?: AlignmentPayload;
  normalized_alignment?: AlignmentPayload;
}

/** Convert ElevenLabs character-level alignment arrays into word-level timings in milliseconds. */
export function alignmentToWordTimings(alignment: AlignmentPayload | undefined): {
  wordTimings: WordTiming[];
  durationMs: number;
} {
  const chars = alignment?.characters ?? [];
  const starts = alignment?.character_start_times_seconds ?? [];
  const ends = alignment?.character_end_times_seconds ?? [];
  const len = Math.min(chars.length, starts.length, ends.length);
  if (len === 0) return { wordTimings: [], durationMs: 0 };

  const wordTimings: WordTiming[] = [];
  let buf = "";
  let wordStart = -1;
  let wordEnd = 0;

  for (let i = 0; i < len; i++) {
    const ch = chars[i] ?? "";
    const s = starts[i] ?? 0;
    const e = ends[i] ?? s;
    if (/\s/.test(ch)) {
      if (buf) {
        wordTimings.push({
          word: buf,
          startMs: Math.round(wordStart * 1000),
          endMs: Math.round(wordEnd * 1000),
        });
        buf = "";
        wordStart = -1;
      }
    } else {
      if (wordStart < 0) wordStart = s;
      buf += ch;
      wordEnd = e;
    }
  }
  if (buf) {
    wordTimings.push({
      word: buf,
      startMs: Math.round(wordStart * 1000),
      endMs: Math.round(wordEnd * 1000),
    });
  }

  const lastEnd = ends[len - 1] ?? 0;
  return { wordTimings, durationMs: Math.max(0, Math.round(lastEnd * 1000)) };
}

function apiKey(envOpts?: PersonaEnvOptions): string {
  const key = resolvePersonaEnv("ELEVENLABS_API_KEY", envOpts);
  if (!key) {
    throw new ToolError(
      "ELEVENLABS_API_KEY is not set. Configure it in ~/.ops/persona.env, your environment, or via ops-bitwarden.",
    );
  }
  return key;
}

export function createElevenLabsProvider(
  fetchImpl: typeof fetch = fetch,
  baseUrl = DEFAULT_BASE_URL,
  envOpts?: PersonaEnvOptions,
): VoiceProvider {
  return {
    id: "elevenlabs",
    displayName: "ElevenLabs",
    isConfigured: () => Boolean(resolvePersonaEnv("ELEVENLABS_API_KEY", envOpts)),

    async enrollVoice(req: VoiceEnrollRequest): Promise<VoiceEnrollResult> {
      const key = apiKey(envOpts);
      if (!req.samplePaths.length) {
        throw new ToolError("at least one audio sample file is required");
      }
      const form = new FormData();
      form.append("name", req.name);
      if (req.description) form.append("description", req.description);
      for (const samplePath of req.samplePaths) {
        const st = statSync(samplePath);
        if (!st.isFile()) {
          throw new ToolError(`audio sample is not a file: ${samplePath}`);
        }
        if (st.size > MAX_UPLOAD_BYTES) {
          throw new ToolError(`audio sample exceeds size limit: ${samplePath}`);
        }
        const bytes = readFileSync(samplePath);
        form.append("files", new Blob([bytes]), basename(samplePath));
      }

      const res = await fetchImpl(`${baseUrl}/voices/add`, {
        method: "POST",
        headers: { "xi-api-key": key },
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`ElevenLabs voice enroll failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as { voice_id?: string };
      if (!data.voice_id) {
        throw new ToolError("ElevenLabs did not return a voice_id");
      }
      return {
        provider: "elevenlabs",
        voiceId: data.voice_id,
        name: req.name,
      };
    },

    async synthesize(
      req: SynthesizeRequest,
    ): Promise<Omit<SynthesizeResult, "cached" | "cacheKey">> {
      const key = apiKey(envOpts);
      const modelId = req.modelId || DEFAULT_MODEL_ID;
      const url = `${baseUrl}/text-to-speech/${encodeURIComponent(req.voiceId)}/with-timestamps`;
      const payload: Record<string, unknown> = {
        text: req.text,
        model_id: modelId,
      };
      const voiceSettings: Record<string, unknown> = {};
      if (req.speed !== undefined) voiceSettings.speed = req.speed;
      if (req.stability !== undefined) voiceSettings.stability = req.stability;
      if (req.similarityBoost !== undefined) voiceSettings.similarity_boost = req.similarityBoost;
      if (req.style !== undefined) voiceSettings.style = req.style;
      if (req.useSpeakerBoost !== undefined) voiceSettings.use_speaker_boost = req.useSpeakerBoost;
      if (Object.keys(voiceSettings).length > 0) {
        payload.voice_settings = voiceSettings;
      }

      const res = await fetchImpl(url, {
        method: "POST",
        headers: {
          "xi-api-key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`ElevenLabs synthesize failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as ElevenLabsTimestampResponse;
      if (!data.audio_base64) {
        throw new ToolError("ElevenLabs response missing audio_base64");
      }
      mkdirSync(dirname(req.outputPath), { recursive: true });
      writeFileSync(req.outputPath, Buffer.from(data.audio_base64, "base64"));

      const { wordTimings, durationMs } = alignmentToWordTimings(
        data.alignment ?? data.normalized_alignment,
      );
      return {
        provider: "elevenlabs",
        audioPath: req.outputPath,
        durationMs,
        wordTimings,
      };
    },
  };
}
