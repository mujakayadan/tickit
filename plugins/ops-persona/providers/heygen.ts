import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname } from "node:path";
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
import { extractProviderJobError } from "./job-error.ts";

const API_BASE = "https://api.heygen.com";
const REQUEST_TIMEOUT_MS = 60_000;
const HEYGEN_MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const HEYGEN_MAX_MEDIA_BYTES = 50 * 1024 * 1024;

function apiKey(envOpts?: PersonaEnvOptions): string {
  const key = resolvePersonaEnv("HEYGEN_API_KEY", envOpts);
  if (!key) {
    throw new ToolError(
      "HEYGEN_API_KEY is not set. Configure it in ~/.ops/persona.env, your environment, or via ops-bitwarden.",
    );
  }
  return key;
}

function contentTypeFor(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".m4a":
      return "audio/mp4";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".mp4":
      return "video/mp4";
    case ".mov":
      return "video/quicktime";
    case ".webm":
      return "video/webm";
    default:
      return "application/octet-stream";
  }
}

export function mapHeyGenStatus(raw: string | undefined): JobStatus {
  switch ((raw ?? "").toLowerCase()) {
    case "pending":
    case "waiting":
      return "queued";
    case "processing":
      return "running";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    default:
      return "running";
  }
}

async function uploadAsset(
  filePath: string,
  key: string,
  fetchImpl: typeof fetch,
  apiBase: string,
): Promise<{ assetId: string; url?: string | undefined; mimeType?: string | undefined }> {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new ToolError(`asset path is not a file: ${filePath}`);
  }
  const mime = contentTypeFor(filePath);
  const limit = mime.startsWith("image/") ? HEYGEN_MAX_IMAGE_BYTES : HEYGEN_MAX_MEDIA_BYTES;
  if (st.size > limit) {
    throw new ToolError(
      `asset exceeds HeyGen ${Math.round(limit / (1024 * 1024))} MB upload limit: ${filePath}`,
    );
  }

  const form = new FormData();
  form.append("file", new Blob([readFileSync(filePath)], { type: mime }), basename(filePath));

  const res = await fetchImpl(`${apiBase}/v3/assets`, {
    method: "POST",
    headers: {
      "x-api-key": key,
    },
    body: form,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    throw new ToolError(`HeyGen asset upload failed (${res.status}): ${body}`);
  }
  const json = (await res.json()) as {
    data?: { asset_id?: string; id?: string; url?: string; mime_type?: string };
  };
  const assetId = json.data?.asset_id ?? json.data?.id;
  if (!assetId) {
    throw new ToolError("HeyGen /v3/assets upload did not return data.asset_id");
  }
  return { assetId, url: json.data?.url, mimeType: json.data?.mime_type };
}

export function createHeyGenProvider(
  fetchImpl: typeof fetch = fetch,
  apiBase = API_BASE,
  envOpts?: PersonaEnvOptions,
): AvatarProvider {
  return {
    id: "heygen",
    displayName: "HeyGen",
    capabilities: {
      talkingHead: true,
      view3d: false,
      transparentBg: true,
    },
    isConfigured: () => Boolean(resolvePersonaEnv("HEYGEN_API_KEY", envOpts)),

    async enrollLikeness(req: AvatarEnrollRequest): Promise<AvatarEnrollResult> {
      const key = apiKey(envOpts);
      if (req.mode === "3d") {
        throw new ToolError(
          'HeyGen does not support mode "3d". Use mode "talking_head" or configure a local-http 3DGS backend.',
        );
      }
      const primary = req.mediaPaths[0];
      if (!primary) {
        throw new ToolError("at least one portrait image or video file is required");
      }
      const uploaded = await uploadAsset(primary, key, fetchImpl, apiBase);

      const avatarRes = await fetchImpl(`${apiBase}/v3/avatars`, {
        method: "POST",
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: "photo",
          name: req.name,
          file: {
            type: "asset_id",
            asset_id: uploaded.assetId,
          },
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!avatarRes.ok) {
        const body = (await avatarRes.text()).slice(0, 400);
        throw new ToolError(`HeyGen avatar create failed (${avatarRes.status}): ${body}`);
      }
      const avatarJson = (await avatarRes.json()) as {
        data?: { avatar_item?: { id?: string }; id?: string };
      };
      const lookId = avatarJson.data?.avatar_item?.id ?? avatarJson.data?.id;
      if (!lookId) {
        throw new ToolError("HeyGen /v3/avatars did not return data.avatar_item.id");
      }
      return {
        provider: "heygen",
        avatarId: lookId,
        mode: req.mode,
        name: req.name,
      };
    },

    async submitRender(req: AvatarRenderRequest): Promise<{ jobId: string }> {
      const key = apiKey(envOpts);
      const audio = await uploadAsset(req.audioPath, key, fetchImpl, apiBase);

      const body: Record<string, unknown> = {
        type: "avatar",
        avatar_id: req.avatarId,
        audio_asset_id: audio.assetId,
        aspect_ratio: req.framing === "pip" ? "1:1" : "16:9",
        resolution: req.framing === "pip" ? "720p" : "1080p",
        output_format: "mp4",
      };

      const res = await fetchImpl(`${apiBase}/v3/videos`, {
        method: "POST",
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        throw new ToolError(`HeyGen video generate failed (${res.status}): ${text}`);
      }
      const json = (await res.json()) as {
        video_id?: string;
        data?: { video_id?: string; id?: string };
      };
      const jobId = json.data?.video_id ?? json.data?.id ?? json.video_id;
      if (!jobId) {
        throw new ToolError("HeyGen /v3/videos did not return video_id");
      }
      return { jobId };
    },

    async getJob(jobId: string, cacheVideoPath?: string): Promise<AvatarJobResult> {
      const key = apiKey(envOpts);
      const url = `${apiBase}/v3/videos/${encodeURIComponent(jobId)}`;
      const res = await fetchImpl(url, {
        method: "GET",
        headers: { "x-api-key": key },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        throw new ToolError(`HeyGen video status failed (${res.status}): ${text}`);
      }
      const json = (await res.json()) as {
        status?: string;
        video_url?: string;
        duration?: number;
        code?: string | number;
        message?: string;
        detail?: unknown;
        error?: unknown;
        data?: {
          status?: string;
          video_url?: string;
          duration?: number;
          code?: string | number;
          message?: string;
          detail?: unknown;
          error?: unknown;
        };
      };
      const payload = json.data ?? json;
      const status = mapHeyGenStatus(payload.status);
      const videoUrl = payload.video_url;
      const durationMs =
        typeof payload.duration === "number" ? Math.round(payload.duration * 1000) : undefined;
      const error =
        status === "failed"
          ? extractProviderJobError({
              error: payload.error ?? json.error,
              code: payload.code ?? json.code,
              message: payload.message ?? json.message,
              detail: payload.detail ?? json.detail,
            })
          : undefined;

      let videoPath: string | undefined;
      if (status === "done" && videoUrl && cacheVideoPath) {
        const dl = await fetchImpl(videoUrl, {
          method: "GET",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!dl.ok) {
          throw new ToolError(`failed downloading HeyGen video (${dl.status})`);
        }
        const buf = Buffer.from(await dl.arrayBuffer());
        mkdirSync(dirname(cacheVideoPath), { recursive: true });
        writeFileSync(cacheVideoPath, buf);
        videoPath = cacheVideoPath;
      }

      return {
        jobId,
        provider: "heygen",
        status,
        videoPath,
        videoUrl,
        durationMs,
        ...(error ? { error } : {}),
      };
    },
  };
}
