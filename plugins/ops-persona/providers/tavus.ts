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
} from "../types.ts";
import { MAX_UPLOAD_BYTES } from "../vault.ts";
import { extractProviderJobError } from "./job-error.ts";

const API_BASE = "https://tavusapi.com/v2";
const REQUEST_TIMEOUT_MS = 60_000;

function apiKey(envOpts?: PersonaEnvOptions): string {
  const key = resolvePersonaEnv("TAVUS_API_KEY", envOpts);
  if (!key) {
    throw new ToolError(
      "TAVUS_API_KEY is not set. Configure it in ~/.ops/persona.env, your environment, or via ops-bitwarden.",
    );
  }
  return key;
}

export function mapTavusStatus(raw: string | undefined): JobStatus {
  switch ((raw ?? "").toLowerCase()) {
    case "queued":
      return "queued";
    case "generating":
    case "processing":
      return "running";
    case "ready":
    case "completed":
      return "done";
    case "error":
    case "failed":
      return "failed";
    default:
      return "running";
  }
}

export function createTavusProvider(
  fetchImpl: typeof fetch = fetch,
  apiBase = API_BASE,
  envOpts?: PersonaEnvOptions,
): AvatarProvider {
  return {
    id: "tavus",
    displayName: "Tavus",
    capabilities: {
      talkingHead: true,
      view3d: false,
      transparentBg: false,
    },
    isConfigured: () => Boolean(resolvePersonaEnv("TAVUS_API_KEY", envOpts)),

    async enrollLikeness(req: AvatarEnrollRequest): Promise<AvatarEnrollResult> {
      apiKey(envOpts);
      if (req.mode === "3d") {
        throw new ToolError(
          'Tavus does not support mode "3d". Use mode "talking_head" or configure a local-http 3DGS backend.',
        );
      }
      throw new ToolError(
        "Tavus personal replicas require a hosted consent + training video URL. Train the replica in Tavus or pass your replica_id directly to persona_profile_set.",
      );
    },

    async submitRender(req: AvatarRenderRequest): Promise<{ jobId: string }> {
      const key = apiKey(envOpts);
      const st = statSync(req.audioPath);
      if (!st.isFile() || st.size > MAX_UPLOAD_BYTES) {
        throw new ToolError(`invalid audio file for Tavus render: ${req.audioPath}`);
      }
      const audioBase64 = readFileSync(req.audioPath).toString("base64");
      const res = await fetchImpl(`${apiBase}/videos`, {
        method: "POST",
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          replica_id: req.avatarId,
          audio_base64: audioBase64,
          audio_filename: basename(req.audioPath),
          background_url: undefined,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        throw new ToolError(`Tavus video render failed (${res.status}): ${text}`);
      }
      const json = (await res.json()) as { video_id?: string };
      if (!json.video_id) {
        throw new ToolError("Tavus video render did not return video_id");
      }
      return { jobId: json.video_id };
    },

    async getJob(jobId: string, cacheVideoPath?: string): Promise<AvatarJobResult> {
      const key = apiKey(envOpts);
      const res = await fetchImpl(`${apiBase}/videos/${encodeURIComponent(jobId)}`, {
        method: "GET",
        headers: { "x-api-key": key },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        throw new ToolError(`Tavus video status failed (${res.status}): ${text}`);
      }
      const json = (await res.json()) as {
        status?: string;
        download_url?: string;
        hosted_url?: string;
        status_details?: unknown;
        error?: unknown;
        error_code?: string | number;
        code?: string | number;
        error_message?: string;
        message?: string;
        detail?: unknown;
      };
      const status = mapTavusStatus(json.status);
      const videoUrl = json.download_url ?? json.hosted_url;
      const error =
        status === "failed"
          ? extractProviderJobError({
              error: json.error,
              code: json.error_code ?? json.code,
              message: json.error_message ?? json.message,
              detail: json.detail,
              statusDetails: json.status_details,
            })
          : undefined;

      let videoPath: string | undefined;
      if (status === "done" && json.download_url && cacheVideoPath) {
        const dl = await fetchImpl(json.download_url, {
          method: "GET",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!dl.ok) {
          throw new ToolError(`failed downloading Tavus video (${dl.status})`);
        }
        const buf = Buffer.from(await dl.arrayBuffer());
        mkdirSync(dirname(cacheVideoPath), { recursive: true });
        writeFileSync(cacheVideoPath, buf);
        videoPath = cacheVideoPath;
      }

      return {
        jobId,
        provider: "tavus",
        status,
        videoPath,
        videoUrl,
        ...(error ? { error } : {}),
      };
    },
  };
}
