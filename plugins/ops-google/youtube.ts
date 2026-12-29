import { basename } from "node:path";
import { absPath, checkPath } from "./lib/core/paths.ts";
import { bool, int, list, obj, oneOf, str, tool } from "./lib/core/schema-helpers.ts";
import type { ProviderConfig } from "./lib/core/types.ts";
import {
  checkYouTubeUploadPath,
  lookupPublicYouTubeChannel,
  youtubeChannelReadiness,
  youtubeClient,
} from "./youtube-api.ts";

function scopeYouTubeUpload(rawPath: string, pcfg: ProviderConfig): string | undefined {
  try {
    checkYouTubeUploadPath(rawPath, pcfg.scope.allowedRoots);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

const channelId = str("Exact channel ID returned by google_youtube_channel.", {
  pattern: "^UC[A-Za-z0-9_-]{22}$",
});
const handle = str(
  'Public YouTube @handle for read-only channel discovery without upload authorization (e.g. "@channel").',
  { pattern: "^@?[A-Za-z0-9._-]{3,30}$" },
);
const videoId = str("Video ID on the selected channel.", { pattern: "^[A-Za-z0-9_-]{11}$" });
const language = str("ISO 639-1 language.", { pattern: "^[a-z]{2}$" });
export const youtubeTools = [
  tool({
    name: "google_youtube_channel",
    title: "Identify YouTube channel or check readiness",
    tier: "read",
    description:
      "Check YouTube OAuth readiness and return the authenticated channel (independent of gog), or pass `handle` / `channelId` for public read-only channel discovery without upload authorization.",
    input: obj({
      handle,
      channelId: str(
        'Public YouTube channel ID ("UC...") for read-only channel discovery without upload authorization.',
        { pattern: "^UC[A-Za-z0-9_-]{22}$" },
      ),
    }),
    run: async (a) =>
      a.handle || a.channelId ? lookupPublicYouTubeChannel(a) : youtubeChannelReadiness(),
  }),
  tool({
    name: "google_youtube_status",
    title: "Review a YouTube release",
    tier: "read",
    description:
      "Check channel ownership, video visibility, processing, audience declarations and caption readiness, with optional bounded polling until upload processing leaves 'uploaded'.",
    input: obj(
      {
        channelId,
        videoId,
        waitForProcessing: bool(
          'Poll every 4 seconds until status.uploadStatus leaves "uploaded" (e.g. "processed", "failed", "rejected") or timeoutSec elapses.',
          false,
        ),
        timeoutSec: int(
          "Maximum seconds to wait when waitForProcessing is true (5 to 120; default 60).",
          { minimum: 5, maximum: 120, default: 60 },
        ),
      },
      ["channelId", "videoId"],
    ),
    run: async (a) =>
      (await youtubeClient()).inspect(a.channelId, a.videoId, {
        waitForProcessing: a.waitForProcessing,
        timeoutSec: a.timeoutSec,
      }),
  }),
  tool({
    name: "google_youtube_upload",
    title: "Upload a private YouTube video",
    tier: "write",
    description:
      "After upload approval, stage an MP4 privately with subscriber notifications off. Verify the channel, metadata, audience and synthetic media declaration first. Never publishes.",
    input: obj(
      {
        channelId,
        path: absPath("Local MP4."),
        title: str("Approved title.", { minLength: 1, maxLength: 100, pattern: "^[^<>]+$" }),
        description: str("Approved description including optional chapter timestamps.", {
          maxLength: 5000,
          pattern: "^[^<>]*$",
        }),
        language,
        madeForKids: bool("Owner's audience designation."),
        syntheticMedia: bool("Contains realistic altered or synthetic media."),
      },
      ["channelId", "path", "title", "description", "language", "madeForKids", "syntheticMedia"],
    ),
    summarize: (a) => `upload ${basename(a.path)} privately to ${a.channelId} as ${a.title}`,
    run: async (a, ctx) => {
      const path = checkPath(a.path, ctx.provider.scope.allowedRoots, "google");
      return (await youtubeClient()).stage(a.channelId, path, a);
    },
  }),
  tool({
    name: "google_youtube_caption",
    title: "Attach YouTube subtitles",
    tier: "write",
    description:
      "After approval, attach one UTF-8 SRT as a non-draft language track on an unscheduled private video. Does not replace existing manual tracks.",
    input: obj({ channelId, videoId, language, path: absPath("Local SRT.") }, [
      "channelId",
      "videoId",
      "language",
      "path",
    ]),
    summarize: (a) => `attach ${basename(a.path)} (${a.language}) to ${a.channelId}/${a.videoId}`,
    run: async (a, ctx) => {
      const path = checkPath(a.path, ctx.provider.scope.allowedRoots, "google");
      return (await youtubeClient()).caption(a.channelId, a.videoId, a.language, path);
    },
  }),
  tool({
    name: "google_youtube_thumbnail",
    title: "Upload a custom YouTube thumbnail",
    tier: "write",
    description:
      "After approval, validate channel ownership of videoId, verify local PNG or JPEG magic bytes (<= 2 MB) outside ~/.ops, and upload a custom video thumbnail.",
    input: obj(
      {
        channelId,
        videoId,
        file: absPath("Local PNG or JPEG thumbnail image (<= 2 MB)."),
      },
      ["channelId", "videoId", "file"],
    ),
    scope: (a, pcfg) => scopeYouTubeUpload(a.file, pcfg),
    summarize: (a) => `upload thumbnail ${basename(a.file)} to ${a.channelId}/${a.videoId}`,
    run: async (a, ctx) => {
      const file = checkYouTubeUploadPath(a.file, ctx.provider.scope.allowedRoots);
      return (await youtubeClient()).thumbnail(a.channelId, a.videoId, file, {
        allowedRoots: ctx.provider.scope.allowedRoots,
      });
    },
  }),
  tool({
    name: "google_youtube_publish",
    title: "Change YouTube video visibility",
    tier: "privileged",
    description:
      "Only on separate explicit visibility approval, change an unscheduled video's visibility to public, unlisted, or private. Public and unlisted releases require a processed video and every requested manual caption serving.",
    input: obj(
      {
        channelId,
        videoId,
        visibility: oneOf(["public", "unlisted", "private"], "Approved visibility."),
        languages: list(
          language,
          "Required manual captions for public/unlisted release. Use [] for private visibility or an explicitly caption-free release.",
          { maxItems: 12 },
        ),
      },
      ["channelId", "videoId", "visibility", "languages"],
    ),
    confirmHint: "publish:<channelId>:<videoId>:<visibility>:<comma-separated-languages-or-none>",
    confirm: (a) =>
      `publish:${a.channelId}:${a.videoId}:${a.visibility}:${a.languages.join(",") || "none"}`,
    summarize: (a) =>
      `set ${a.channelId}/${a.videoId} visibility to ${a.visibility} with ${a.languages.join(",") || "no required captions"}`,
    run: async (a) =>
      (await youtubeClient()).release(a.channelId, a.videoId, a.visibility, a.languages),
  }),
  tool({
    name: "google_youtube_delete",
    title: "Delete a YouTube video",
    tier: "privileged",
    description:
      "Permanently delete a YouTube video after verifying that it belongs to the selected channel. Irreversible; requires separate explicit typed user confirmation.",
    input: obj({ channelId, videoId }, ["channelId", "videoId"]),
    confirmHint: "delete-youtube:<videoId>",
    confirm: (a) => `delete-youtube:${a.videoId}`,
    summarize: (a) => `permanently delete YouTube video ${a.channelId}/${a.videoId}`,
    run: async (a) => (await youtubeClient()).deleteVideo(a.channelId, a.videoId),
  }),
];
