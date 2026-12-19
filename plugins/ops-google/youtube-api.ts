import { execFile } from "node:child_process";
import { openAsBlob } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { opsHome } from "./lib/core/config.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";

const origin = "https://www.googleapis.com";
const api = `${origin}/youtube/v3/`;
const chunkSize = 8 * 1024 * 1024;

async function credential() {
  const config = join(opsHome(), "google", "youtube");
  const adc = join(config, "application_default_credentials.json");
  if (!(await stat(adc).catch(() => null))?.isFile())
    throw new ToolError(
      "YouTube is not connected. Follow google-setup for dedicated YouTube consent.",
    );
  const args = ["auth", "application-default", "print-access-token", "--quiet"];
  const windows = process.platform === "win32";
  try {
    const { stdout } = await promisify(execFile)(
      windows ? "powershell.exe" : "gcloud",
      windows
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "gcloud.ps1 auth application-default print-access-token --quiet",
          ]
        : args,
      {
        windowsHide: true,
        timeout: 30000,
        env: { ...process.env, CLOUDSDK_CONFIG: config, GOOGLE_APPLICATION_CREDENTIALS: adc },
      },
    );
    if (!stdout.trim() || /\s/.test(stdout.trim())) throw new Error();
    return stdout.trim();
  } catch {
    throw new ToolError(
      "YouTube authorization unavailable. Check gcloud and repeat YouTube consent in google-setup.",
    );
  }
}

interface Resource {
  id: string;
  snippet: {
    title?: string;
    channelId?: string;
    language?: string;
    name?: string;
    status?: string;
    isDraft?: boolean;
    trackKind?: string;
  };
  status?: {
    privacyStatus?: string;
    uploadStatus?: string;
    publishAt?: string;
    containsSyntheticMedia?: boolean;
    selfDeclaredMadeForKids?: boolean;
    embeddable?: boolean;
    license?: string;
    publicStatsViewable?: boolean;
  };
}

export async function youtubeClient() {
  return clientFor(await credential(), fetch);
}

export function clientFor(access: string, request: typeof fetch) {
  async function send(url: string, init: RequestInit = {}, chunk = false) {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${access}`);
    const response = await request(url, {
      ...init,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(120000),
    }).catch(() => {
      throw new ToolError(
        "YouTube connection interrupted. Check the channel before retrying a write.",
      );
    });
    if (!response.ok && !(chunk && response.status === 308)) {
      await response.body?.cancel();
      throw new ToolError(
        `YouTube returned HTTP ${response.status}. Check channel permissions, API access and quota before retrying.`,
      );
    }
    return response;
  }
  async function list(query: string): Promise<Resource[]> {
    const data = (await (await send(api + query)).json()) as { items?: Resource[] };
    return data.items ?? [];
  }
  async function channel(expected?: string) {
    const channels = await list("channels?part=snippet&mine=true");
    const item = channels[0];
    if (channels.length !== 1 || !item?.id || (expected && item.id !== expected))
      throw new ToolError("Expected exactly one matching authenticated YouTube channel");
    return { channelId: item.id, title: item.snippet.title };
  }
  async function inspect(channelId: string, videoId: string) {
    await channel(channelId);
    const [video] = await list(`videos?part=snippet,status&id=${videoId}`);
    if (!video || video.id !== videoId || video.snippet.channelId !== channelId || !video.status)
      throw new ToolError("Video does not belong to the selected YouTube channel");
    const tracks = await list(`captions?part=snippet&videoId=${videoId}`);
    return {
      videoId,
      channelId,
      title: video.snippet.title,
      status: video.status,
      tracks: tracks.map(({ id, snippet: s }) => ({
        id,
        language: s.language,
        name: s.name,
        status: s.status,
        draft: s.isDraft,
        kind: s.trackKind,
      })),
    };
  }
  async function upload(kind: "videos" | "captions", metadata: object, blob: Blob) {
    const path = `/upload/youtube/v3/${kind}`;
    const parts = kind === "videos" ? "snippet,status&notifySubscribers=false" : "snippet";
    const response = await send(`${origin}${path}?uploadType=resumable&part=${parts}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Upload-Content-Length": String(blob.size),
        "X-Upload-Content-Type": blob.type,
      },
      body: JSON.stringify(metadata),
    });
    const location = response.headers.get("location");
    await response.body?.cancel();
    const session = location && URL.canParse(location) ? new URL(location) : null;
    if (
      !session ||
      ![origin, "https://youtube.googleapis.com"].includes(session.origin) ||
      session.username ||
      session.password ||
      session.pathname !== path ||
      !session.searchParams.has("upload_id")
    )
      throw new ToolError("Invalid YouTube upload session");
    for (let offset = 0; offset < blob.size; ) {
      const end = Math.min(blob.size, offset + chunkSize);
      const result = await send(
        session.href,
        {
          method: "PUT",
          body: blob.slice(offset, end, blob.type),
          headers: {
            "Content-Type": blob.type,
            "Content-Range": `bytes ${offset}-${end - 1}/${blob.size}`,
          },
        },
        true,
      );
      if (result.status !== 308) {
        const item = (await result.json()) as Resource;
        if (end !== blob.size || !item.id)
          throw new ToolError("Unexpected upload response. Check YouTube Studio.");
        return item;
      }
      await result.body?.cancel();
      const range = result.headers.get("Range")?.match(/^bytes=0-(\d+)$/);
      if (!range || Number(range[1]) !== end - 1)
        throw new ToolError("Unexpected YouTube upload offset");
      offset = end;
    }
    throw new ToolError("YouTube upload completion unconfirmed. Check YouTube Studio.");
  }
  return {
    channel,
    inspect,
    async stage(
      channelId: string,
      file: string,
      details: {
        title: string;
        description: string;
        language: string;
        madeForKids: boolean;
        syntheticMedia: boolean;
      },
    ) {
      await channel(channelId);
      const blob = await openAsBlob(file, { type: "video/mp4" });
      if (!/\.mp4$/i.test(file) || (await blob.slice(4, 8).text()) !== "ftyp")
        throw new ToolError("Expected an MP4 video");
      const { title, description, language, madeForKids, syntheticMedia } = details;
      if (!title.trim() || Buffer.byteLength(description) > 5000)
        throw new ToolError("Invalid title or description exceeds 5000 bytes");
      const result = await upload(
        "videos",
        {
          snippet: {
            title,
            description,
            defaultLanguage: language,
            defaultAudioLanguage: language,
          },
          status: {
            privacyStatus: "private",
            selfDeclaredMadeForKids: madeForKids,
            containsSyntheticMedia: syntheticMedia,
          },
        },
        blob,
      );
      if (result.status?.privacyStatus !== "private" || result.snippet.channelId !== channelId)
        throw new ToolError("Check the upload destination and visibility in YouTube Studio.");
      return {
        videoId: result.id,
        channelId,
        privacy: "private",
        url: `https://studio.youtube.com/video/${result.id}/edit`,
      };
    },
    async caption(channelId: string, videoId: string, language: string, file: string) {
      const { status, tracks } = await inspect(channelId, videoId);
      if (status.privacyStatus !== "private" || status.publishAt)
        throw new ToolError("Captions require an unscheduled private video");
      if (tracks.some((t) => t.language === language && t.kind !== "ASR"))
        throw new ToolError("A manual track already exists for this language");
      const blob = await openAsBlob(file, { type: "application/octet-stream" });
      if (!/\.srt$/i.test(file) || blob.size > 2000000)
        throw new ToolError("Expected an SRT up to 2 MB");
      const text = new TextDecoder("utf-8", { fatal: true })
        .decode(await blob.arrayBuffer())
        .trim()
        .replace(/\r\n/g, "\n");
      if (
        !text
          .split(/\n{2,}/)
          .every((c) =>
            /^\d+\n\d\d:[0-5]\d:[0-5]\d,\d{3} --> \d\d:[0-5]\d:[0-5]\d,\d{3}\n\S/.test(c),
          )
      )
        throw new ToolError("Invalid UTF-8 SRT");
      const item = await upload(
        "captions",
        { snippet: { videoId, language, name: language, isDraft: false } },
        blob,
      );
      return { videoId, language, trackId: item.id, status: item.snippet.status };
    },
    async release(
      channelId: string,
      videoId: string,
      visibility: "public" | "unlisted",
      languages: string[],
    ) {
      const { status, tracks } = await inspect(channelId, videoId);
      if (
        status.privacyStatus !== "private" ||
        status.publishAt ||
        status.uploadStatus !== "processed"
      )
        throw new ToolError("Release requires an unscheduled, processed private video");
      for (const lang of languages)
        if (
          !tracks.some(
            (t) =>
              t.language === lang &&
              t.kind === "standard" &&
              t.status === "serving" &&
              t.draft === false,
          )
        )
          throw new ToolError(`Missing ready caption track for ${lang}`);
      const {
        license,
        embeddable,
        publicStatsViewable,
        selfDeclaredMadeForKids,
        containsSyntheticMedia,
      } = status;
      const result = (await (
        await send(`${api}videos?part=status`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: videoId,
            status: {
              privacyStatus: visibility,
              license,
              embeddable,
              publicStatsViewable,
              selfDeclaredMadeForKids,
              containsSyntheticMedia,
            },
          }),
        })
      ).json()) as Resource;
      if (result.id !== videoId || result.status?.privacyStatus !== visibility)
        throw new ToolError("YouTube did not confirm requested visibility. Check YouTube Studio.");
      return { channelId, videoId, visibility, url: `https://www.youtube.com/watch?v=${videoId}` };
    },
  };
}
