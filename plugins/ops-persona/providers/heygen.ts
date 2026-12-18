import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname } from "node:path";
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

const API_BASE = "https://api.heygen.com";
const UPLOAD_BASE = "https://upload.heygen.com";
const REQUEST_TIMEOUT_MS = 60_000;

function apiKey(): string {
  const key = process.env.HEYGEN_API_KEY?.trim();
  if (!key) {
    throw new ToolError(
      "HEYGEN_API_KEY is not set. Configure it in your environment or via ops-bitwarden.",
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
  uploadBase: string,
): Promise<{ assetId: string; imageKey?: string | undefined }> {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new ToolError(`asset path is not a file: ${filePath}`);
  }
  if (st.size > MAX_UPLOAD_BYTES) {
    throw new ToolError(`asset exceeds size limit: ${filePath}`);
  }
  const bytes = readFileSync(filePath);
  const res = await fetchImpl(`${uploadBase}/v1/asset`, {
    method: "POST",
    headers: {
      "x-api-key": key,
      "content-type": contentTypeFor(filePath),
    },
    body: bytes,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    throw new ToolError(`HeyGen asset upload failed (${res.status}): ${body}`);
  }
  const json = (await res.json()) as {
    data?: { id?: string; image_key?: string };
  };
  const assetId = json.data?.id;
  if (!assetId) {
    throw new ToolError("HeyGen asset upload did not return data.id");
  }
  return { assetId, imageKey: json.data?.image_key };
}

export function createHeyGenProvider(
  fetchImpl: typeof fetch = fetch,
  apiBase = API_BASE,
  uploadBase = UPLOAD_BASE,
): AvatarProvider {
  return {
    id: "heygen",
    displayName: "HeyGen",
    capabilities: {
      talkingHead: true,
      view3d: false,
      transparentBg: true,
    },
    isConfigured: () => Boolean(process.env.HEYGEN_API_KEY?.trim()),

    async enrollLikeness(req: AvatarEnrollRequest): Promise<AvatarEnrollResult> {
      const key = apiKey();
      if (req.mode === "3d") {
        throw new ToolError(
          'HeyGen does not support mode "3d". Use mode "talking_head" or configure a local-http 3DGS backend.',
        );
      }
      const primary = req.mediaPaths[0];
      if (!primary) {
        throw new ToolError("at least one portrait image or video file is required");
      }
      const uploaded = await uploadAsset(primary, key, fetchImpl, uploadBase);
      if (!uploaded.imageKey) {
        return {
          provider: "heygen",
          avatarId: uploaded.assetId,
          mode: req.mode,
          name: req.name,
        };
      }

      const res = await fetchImpl(`${apiBase}/v2/photo_avatar/avatar_group/create`, {
        method: "POST",
        headers: {
          "x-api-key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          name: req.name,
          image_key: uploaded.imageKey,
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = (await res.text()).slice(0, 400);
        throw new ToolError(`HeyGen avatar group create failed (${res.status}): ${body}`);
      }
      const data = (await res.json()) as {
        data?: { group_id?: string; id?: string };
      };
      const avatarId = data.data?.id ?? data.data?.group_id ?? uploaded.assetId;
      return {
        provider: "heygen",
        avatarId,
        mode: req.mode,
        name: req.name,
      };
    },

    async submitRender(req: AvatarRenderRequest): Promise<{ jobId: string }> {
      const key = apiKey();
      const audio = await uploadAsset(req.audioPath, key, fetchImpl, uploadBase);

      const character =
        req.avatarType === "photo"
          ? { type: "talking_photo", talking_photo_id: req.avatarId }
          : { type: "avatar", avatar_id: req.avatarId, avatar_style: "normal" };

      const background =
        req.background === "chroma" || req.background === "transparent"
          ? { type: "color", value: "#00FF00" }
          : undefined;

      const body = {
        video_inputs: [
          {
            character,
            voice: {
              type: "audio",
              audio_asset_id: audio.assetId,
            },
            ...(background ? { background } : {}),
          },
        ],
        dimension: {
          width: req.width ?? (req.framing === "pip" ? 720 : 1920),
          height: req.height ?? (req.framing === "pip" ? 720 : 1080),
        },
      };

      const res = await fetchImpl(`${apiBase}/v2/video/generate`, {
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
      const json = (await res.json()) as { data?: { video_id?: string } };
      const jobId = json.data?.video_id;
      if (!jobId) {
        throw new ToolError("HeyGen video generate did not return data.video_id");
      }
      return { jobId };
    },

    async getJob(jobId: string, cacheVideoPath?: string): Promise<AvatarJobResult> {
      const key = apiKey();
      const url = `${apiBase}/v1/video_status.get?video_id=${encodeURIComponent(jobId)}`;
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
        data?: {
          status?: string;
          video_url?: string;
          duration?: number;
          error?: string | { message?: string };
        };
      };
      const status = mapHeyGenStatus(json.data?.status);
      const videoUrl = json.data?.video_url;
      const durationMs =
        typeof json.data?.duration === "number" ? Math.round(json.data.duration * 1000) : undefined;
      const error =
        typeof json.data?.error === "string" ? json.data.error : json.data?.error?.message;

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
        error,
      };
    },
  };
}
