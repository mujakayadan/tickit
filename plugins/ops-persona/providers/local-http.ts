import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { type PersonaEnvOptions, resolvePersonaEnv } from "../env.ts";
import { ToolError } from "../lib/core/schema-helpers.ts";
import type {
  AvatarEnrollRequest,
  AvatarEnrollResult,
  AvatarJobResult,
  AvatarProvider,
  AvatarRenderRequest,
  JobStatus,
  SynthesizeRequest,
  SynthesizeResult,
  VoiceEnrollRequest,
  VoiceEnrollResult,
  VoiceProvider,
  WordTiming,
} from "../types.ts";
import { MAX_UPLOAD_BYTES } from "../vault.ts";
import { extractProviderJobError } from "./job-error.ts";

const REQUEST_TIMEOUT_MS = 120_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function resolveLocalBaseUrl(override?: string, envOpts?: PersonaEnvOptions): string | null {
  const raw = (override ?? resolvePersonaEnv("OPS_PERSONA_LOCAL_URL", envOpts) ?? "").trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ToolError(`invalid OPS_PERSONA_LOCAL_URL "${raw}"`);
  }
  const isLoopback = LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new ToolError(
      "OPS_PERSONA_LOCAL_URL must use http:// on localhost/127.0.0.1 or https:// for remote endpoints",
    );
  }
  if (parsed.hostname === "169.254.169.254") {
    throw new ToolError("OPS_PERSONA_LOCAL_URL must not target link-local metadata addresses");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function requireBaseUrl(override?: string, envOpts?: PersonaEnvOptions): string {
  const url = resolveLocalBaseUrl(override, envOpts);
  if (!url) {
    throw new ToolError(
      "OPS_PERSONA_LOCAL_URL is not set. Point it to your local inference server (e.g. http://127.0.0.1:8765) in ~/.ops/persona.env or your environment; see the persona-setup skill.",
    );
  }
  return url;
}

function appendFiles(form: FormData, field: string, paths: string[]): void {
  for (const p of paths) {
    const st = statSync(p);
    if (!st.isFile() || st.size > MAX_UPLOAD_BYTES) {
      throw new ToolError(`invalid media file: ${p}`);
    }
    form.append(field, new Blob([readFileSync(p)]), basename(p));
  }
}

export function createLocalVoiceProvider(
  fetchImpl: typeof fetch = fetch,
  baseUrlOverride?: string,
  envOpts?: PersonaEnvOptions,
): VoiceProvider {
  return {
    id: "local-http",
    displayName: "Local HTTP (Self-Hosted)",
    isConfigured: () => Boolean(resolveLocalBaseUrl(baseUrlOverride, envOpts)),

    async enrollVoice(req: VoiceEnrollRequest): Promise<VoiceEnrollResult> {
      const base = requireBaseUrl(baseUrlOverride, envOpts);
      const form = new FormData();
      form.append("name", req.name);
      if (req.description) form.append("description", req.description);
      appendFiles(form, "files", req.samplePaths);

      const res = await fetchImpl(`${base}/voice/enroll`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`local-http voice enroll failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as { voiceId?: string };
      if (!data.voiceId) {
        throw new ToolError("local-http /voice/enroll did not return voiceId");
      }
      return { provider: "local-http", voiceId: data.voiceId, name: req.name };
    },

    async synthesize(
      req: SynthesizeRequest,
    ): Promise<Omit<SynthesizeResult, "cached" | "cacheKey">> {
      const base = requireBaseUrl(baseUrlOverride, envOpts);
      const res = await fetchImpl(`${base}/voice/synthesize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          voiceId: req.voiceId,
          text: req.text,
          modelId: req.modelId,
          speed: req.speed,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`local-http synthesize failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as {
        audioBase64?: string;
        durationMs?: number;
        wordTimings?: WordTiming[];
      };
      if (!data.audioBase64) {
        throw new ToolError("local-http /voice/synthesize did not return audioBase64");
      }
      mkdirSync(dirname(req.outputPath), { recursive: true });
      writeFileSync(req.outputPath, Buffer.from(data.audioBase64, "base64"));
      return {
        provider: "local-http",
        audioPath: req.outputPath,
        durationMs: data.durationMs ?? 0,
        wordTimings: data.wordTimings ?? [],
      };
    },
  };
}

export function createLocalAvatarProvider(
  fetchImpl: typeof fetch = fetch,
  baseUrlOverride?: string,
  envOpts?: PersonaEnvOptions,
): AvatarProvider {
  return {
    id: "local-http",
    displayName: "Local HTTP (Self-Hosted)",
    capabilities: {
      talkingHead: true,
      view3d: true,
      transparentBg: true,
    },
    isConfigured: () => Boolean(resolveLocalBaseUrl(baseUrlOverride, envOpts)),

    async enrollLikeness(req: AvatarEnrollRequest): Promise<AvatarEnrollResult> {
      const base = requireBaseUrl(baseUrlOverride, envOpts);
      const form = new FormData();
      form.append("name", req.name);
      form.append("mode", req.mode);
      appendFiles(form, "files", req.mediaPaths);

      const res = await fetchImpl(`${base}/avatar/enroll`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`local-http avatar enroll failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as { avatarId?: string };
      if (!data.avatarId) {
        throw new ToolError("local-http /avatar/enroll did not return avatarId");
      }
      return {
        provider: "local-http",
        avatarId: data.avatarId,
        mode: req.mode,
        name: req.name,
      };
    },

    async submitRender(req: AvatarRenderRequest): Promise<{ jobId: string }> {
      const base = requireBaseUrl(baseUrlOverride, envOpts);
      const form = new FormData();
      form.append("avatarId", req.avatarId);
      form.append("framing", req.framing);
      form.append("background", req.background);
      appendFiles(form, "audio", [req.audioPath]);

      const res = await fetchImpl(`${base}/avatar/render`, {
        method: "POST",
        body: form,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`local-http avatar render failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as { jobId?: string };
      if (!data.jobId) {
        throw new ToolError("local-http /avatar/render did not return jobId");
      }
      return { jobId: data.jobId };
    },

    async getJob(jobId: string, cacheVideoPath?: string): Promise<AvatarJobResult> {
      const base = requireBaseUrl(baseUrlOverride, envOpts);
      const res = await fetchImpl(`${base}/avatar/jobs/${encodeURIComponent(jobId)}`, {
        method: "GET",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`local-http job status failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as {
        status?: JobStatus;
        videoBase64?: string;
        videoUrl?: string;
        durationMs?: number;
        error?: unknown;
        code?: string | number;
        errorCode?: string | number;
        message?: string;
        errorMessage?: string;
        detail?: unknown;
      };
      const status: JobStatus = data.status ?? "running";
      const error =
        status === "failed"
          ? extractProviderJobError({
              error: data.error,
              code: data.code ?? data.errorCode,
              message: data.message ?? data.errorMessage,
              detail: data.detail,
            })
          : undefined;
      let videoPath: string | undefined;
      if (status === "done" && cacheVideoPath) {
        if (data.videoBase64) {
          mkdirSync(dirname(cacheVideoPath), { recursive: true });
          writeFileSync(cacheVideoPath, Buffer.from(data.videoBase64, "base64"));
          videoPath = cacheVideoPath;
        } else if (data.videoUrl) {
          const dl = await fetchImpl(data.videoUrl, {
            method: "GET",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (!dl.ok) {
            throw new ToolError(`failed downloading local-http video (${dl.status})`);
          }
          mkdirSync(dirname(cacheVideoPath), { recursive: true });
          writeFileSync(cacheVideoPath, Buffer.from(await dl.arrayBuffer()));
          videoPath = cacheVideoPath;
        }
      }
      return {
        jobId,
        provider: "local-http",
        status,
        videoPath,
        videoUrl: data.videoUrl,
        durationMs: data.durationMs,
        ...(error ? { error } : {}),
      };
    },
  };
}
