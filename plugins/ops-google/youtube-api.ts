import { existsSync, openAsBlob, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { opsHome } from "./lib/core/config.ts";
import { checkPath, isWithinRoot } from "./lib/core/paths.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";
import {
  ensureYouTubeAccessToken,
  getYouTubeAuthStatus,
  readYouTubeCredentials,
} from "./youtube-auth.ts";

const origin = "https://www.googleapis.com";
const api = `${origin}/youtube/v3/`;
const publicYouTubeOrigin = "https://www.youtube.com";
const chunkSize = 8 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 65_536;
const MAX_PUBLIC_BODY_BYTES = 262_144;
const MAX_HANDLE_HTML_BYTES = 1_048_576;
const DEFAULT_WAIT_TIMEOUT_SEC = 60;
const MIN_WAIT_TIMEOUT_SEC = 5;
const MAX_WAIT_TIMEOUT_SEC = 120;
const DEFAULT_POLL_INTERVAL_MS = 4_000;
const HANDLE_PATTERN = /^@?[A-Za-z0-9._-]{3,30}$/;
const CHANNEL_ID_PATTERN = /^UC[A-Za-z0-9_-]{22}$/;
const BARE_CHANNEL_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

export type YouTubeApiErrorReason =
  | "accessNotConfigured"
  | "insufficientPermissions"
  | "quotaExceeded"
  | "dailyLimitExceeded"
  | "rateLimitExceeded"
  | "userRateLimitExceeded"
  | "youtubeSignupRequired"
  | "accountSuspended"
  | "channelSuspended"
  | "channelClosed"
  | "forbidden"
  | "authError"
  | "videoNotFound"
  | "channelNotFound"
  | "unknown";

export interface ParsedYouTubeApiError {
  status: number;
  reason: YouTubeApiErrorReason;
  grpcStatus?: string;
  remediation: string;
  message: string;
}

const ALLOWED_GRPC_STATUSES: ReadonlySet<string> = new Set([
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "UNAUTHENTICATED",
  "INVALID_ARGUMENT",
  "NOT_FOUND",
  "FAILED_PRECONDITION",
]);

const REASON_MAP: Readonly<Record<string, YouTubeApiErrorReason>> = {
  accessNotConfigured: "accessNotConfigured",
  SERVICE_DISABLED: "accessNotConfigured",
  youtubeApiNotEnabled: "accessNotConfigured",
  API_KEY_SERVICE_BLOCKED: "accessNotConfigured",
  insufficientPermissions: "insufficientPermissions",
  insufficientScope: "insufficientPermissions",
  ACCESS_TOKEN_SCOPE_INSUFFICIENT: "insufficientPermissions",
  quotaExceeded: "quotaExceeded",
  dailyLimitExceeded: "dailyLimitExceeded",
  dailyLimitExceededUnreg: "dailyLimitExceeded",
  rateLimitExceeded: "rateLimitExceeded",
  userRateLimitExceeded: "userRateLimitExceeded",
  youtubeSignupRequired: "youtubeSignupRequired",
  accountSuspended: "accountSuspended",
  channelSuspended: "channelSuspended",
  channelClosed: "channelClosed",
  forbidden: "forbidden",
  authError: "authError",
  unauthorized: "authError",
  invalidCredentials: "authError",
  videoNotFound: "videoNotFound",
  channelNotFound: "channelNotFound",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function remediationFor(status: number, reason: YouTubeApiErrorReason): string {
  switch (reason) {
    case "accessNotConfigured":
      return "YouTube Data API v3 is disabled or not configured on this Google Cloud project. Enable YouTube Data API v3 in Google Cloud Console (APIs & Services -> Library), wait a few minutes, and retry.";
    case "insufficientPermissions":
      return "The YouTube OAuth token is missing required YouTube scope (https://www.googleapis.com/auth/youtube.force-ssl). Re-authorize using the dedicated YouTube desktop OAuth flow in google-setup.";
    case "quotaExceeded":
      return "The Google Cloud project exceeded its YouTube Data API daily quota. Wait for the daily reset (midnight Pacific Time) or check Quotas in Google Cloud Console.";
    case "dailyLimitExceeded":
      return "The YouTube Data API daily limit for this project was exceeded. Wait for the daily reset or check API quotas in Google Cloud Console.";
    case "rateLimitExceeded":
    case "userRateLimitExceeded":
      return "YouTube Data API rate limit exceeded. Wait briefly before retrying.";
    case "youtubeSignupRequired":
      return "The authorized Google account does not have an active YouTube channel. Create or select a YouTube channel for this account, then re-run YouTube desktop OAuth login in google-setup.";
    case "accountSuspended":
    case "channelSuspended":
    case "channelClosed":
      return "The authorized YouTube account or channel is suspended or closed. Check YouTube Studio account status before retrying.";
    case "forbidden":
      return "The authorized Google account does not have permission for this YouTube channel or operation. Confirm you authorized the channel owner or manager identity and re-run YouTube desktop OAuth login in google-setup if needed.";
    case "authError":
      return "YouTube OAuth credentials are expired, invalid, or revoked. Re-run YouTube desktop OAuth login in google-setup.";
    case "videoNotFound":
      return "The requested YouTube video was not found on this channel. Verify the video ID in YouTube Studio.";
    case "channelNotFound":
      return "The requested YouTube channel was not found. Verify the authorized identity with google_youtube_channel.";
    case "unknown":
      if (status === 403) {
        return "Check that YouTube Data API v3 is enabled, the OAuth token has youtube.force-ssl scope, the account has a YouTube channel, and API quota is available (see google-setup).";
      }
      if (status === 401) {
        return "YouTube OAuth credentials are expired, invalid, or revoked. Re-run YouTube desktop OAuth login in google-setup.";
      }
      return "Check channel permissions, API access, and quota before retrying.";
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

/**
 * Parse Google YouTube Data API error JSON into an allowlisted actionable reason code
 * and static remediation message. Never echoes raw response bodies, tokens, or headers.
 */
export function parseYouTubeApiError(status: number, rawBody: string): ParsedYouTubeApiError {
  let reason: YouTubeApiErrorReason = "unknown";
  let grpcStatus: string | undefined;

  if (rawBody.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawBody);
      if (isRecord(parsed) && isRecord(parsed.error)) {
        const err = parsed.error;
        if (typeof err.status === "string" && ALLOWED_GRPC_STATUSES.has(err.status)) {
          grpcStatus = err.status;
        }
        const candidates: string[] = [];
        if (Array.isArray(err.errors)) {
          for (const item of err.errors) {
            if (isRecord(item) && typeof item.reason === "string") {
              candidates.push(item.reason.trim());
            }
          }
        }
        if (Array.isArray(err.details)) {
          for (const detail of err.details) {
            if (isRecord(detail) && typeof detail.reason === "string") {
              candidates.push(detail.reason.trim());
            }
          }
        }
        for (const candidate of candidates) {
          const mapped = REASON_MAP[candidate];
          if (mapped) {
            reason = mapped;
            break;
          }
        }
        if (reason === "unknown") {
          const rawMessage = typeof err.message === "string" ? err.message : "";
          if (/has not been used in project|is disabled|accessNotConfigured/i.test(rawMessage)) {
            reason = "accessNotConfigured";
          } else if (
            /insufficient authentication scopes|insufficient permission/i.test(rawMessage)
          ) {
            reason = "insufficientPermissions";
          } else if (/daily limit/i.test(rawMessage)) {
            reason = "dailyLimitExceeded";
          } else if (/quota/i.test(rawMessage) || grpcStatus === "RESOURCE_EXHAUSTED") {
            reason = "quotaExceeded";
          } else if (/signup required|no youtube channel/i.test(rawMessage)) {
            reason = "youtubeSignupRequired";
          } else if (status === 401 || grpcStatus === "UNAUTHENTICATED") {
            reason = "authError";
          }
        }
      }
    } catch {
      /* malformed or non-JSON body: fall back to static status guidance */
    }
  }

  if (reason === "unknown" && status === 401) {
    reason = "authError";
  }

  const remediation = remediationFor(status, reason);
  const qualifier = grpcStatus ? `${reason}, ${grpcStatus}` : reason;
  const message =
    reason !== "unknown" || status === 403
      ? `YouTube returned HTTP ${status} (${qualifier}): ${remediation}`
      : `YouTube returned HTTP ${status}${grpcStatus ? ` (${grpcStatus})` : ""}. ${remediation}`;

  return {
    status,
    reason,
    ...(grpcStatus ? { grpcStatus } : {}),
    remediation,
    message,
  };
}

export function formatYouTubeApiError(status: number, rawBody: string): string {
  return parseYouTubeApiError(status, rawBody).message;
}

async function readBoundedErrorBody(
  response: Response,
  maxBytes = MAX_ERROR_BODY_BYTES,
): Promise<string> {
  if (!response.body) {
    return (await response.text().catch(() => "")).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += Math.min(value.byteLength, remaining);
    }
  } catch {
    /* fall back to generic status guidance */
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString("utf8");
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

export type AccessTokenProvider = string | ((forceRefresh?: boolean) => Promise<string>);

export async function youtubeClient() {
  const token = await ensureYouTubeAccessToken();
  return clientFor(
    (forceRefresh) =>
      forceRefresh ? ensureYouTubeAccessToken({ forceRefresh: true }) : Promise.resolve(token),
    fetch,
  );
}

interface PublicChannelItem {
  id?: string;
  snippet?: {
    title?: string;
    description?: string;
    customUrl?: string;
    publishedAt?: string;
  };
  statistics?: {
    viewCount?: string;
    subscriberCount?: string;
    videoCount?: string;
  };
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&apos;", "'");
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i").exec(xml);
  return match?.[1] ? decodeXmlEntities(match[1].trim()) : undefined;
}

function extractMetaContent(
  html: string,
  attr: "property" | "name",
  key: string,
): string | undefined {
  const pattern = new RegExp(
    `<meta[^>]+${attr}=["']${key}["'][^>]+content=["']([^"']+)["']|<meta[^>]+content=["']([^"']+)["'][^>]+${attr}=["']${key}["']`,
    "i",
  );
  const match = pattern.exec(html);
  const raw = match?.[1] ?? match?.[2];
  return raw ? decodeXmlEntities(raw.trim()) : undefined;
}

function normalizeHandle(raw: string): string {
  const trimmed = raw.trim();
  if (!HANDLE_PATTERN.test(trimmed)) {
    throw new ToolError(
      "Invalid YouTube handle. Expected @handle (3-30 letters, digits, ., _, -).",
    );
  }
  return trimmed.startsWith("@") ? trimmed : `@${trimmed}`;
}

function normalizeChannelId(raw: string): string {
  const trimmed = raw.trim();
  if (!CHANNEL_ID_PATTERN.test(trimmed)) {
    throw new ToolError("Invalid YouTube channel ID. Expected UC followed by 22 characters.");
  }
  return trimmed;
}

function normalizeAtomChannelId(raw: string | undefined, fallbackChannelId: string): string {
  const fallback = normalizeChannelId(fallbackChannelId);
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (CHANNEL_ID_PATTERN.test(trimmed)) return trimmed;
  if (BARE_CHANNEL_ID_PATTERN.test(trimmed)) return `UC${trimmed}`;
  return fallback;
}

export function parseAtomFeed(xml: string, fallbackChannelId: string) {
  const channelId = normalizeAtomChannelId(extractXmlTag(xml, "yt:channelId"), fallbackChannelId);
  const title = extractXmlTag(xml, "title") ?? extractXmlTag(xml, "name");
  const entries: Array<{ videoId: string; title: string; published?: string }> = [];
  const entryRe = /<entry>([\s\S]*?)<\/entry>/gi;
  for (let match = entryRe.exec(xml); match && entries.length < 5; match = entryRe.exec(xml)) {
    const block = match[1] ?? "";
    const videoId = extractXmlTag(block, "yt:videoId");
    const entryTitle = extractXmlTag(block, "title");
    const published = extractXmlTag(block, "published");
    if (videoId && entryTitle) {
      entries.push({ videoId, title: entryTitle, ...(published ? { published } : {}) });
    }
  }
  return {
    mode: "public" as const,
    source: "public_feed" as const,
    channelId,
    ...(title ? { title } : {}),
    channelUrl: `${publicYouTubeOrigin}/channel/${channelId}`,
    latestVideos: entries,
  };
}

export function extractChannelIdFromHandleHtml(html: string): string | undefined {
  const patterns: readonly RegExp[] = [
    /<link\b[^>]*\btype=["']application\/rss\+xml["'][^>]*\bhref=["'][^"']*?\bchannel_id=(UC[A-Za-z0-9_-]{22})(?:["'&#?]|$)/i,
    /<link\b[^>]*\bhref=["'][^"']*?\bchannel_id=(UC[A-Za-z0-9_-]{22})(?:["'&#?])[^>]*\btype=["']application\/rss\+xml["']/i,
    /(?:\/|\\\/)feeds(?:\/|\\\/)videos\.xml\?[^"'<>\s]*?\bchannel_id=(UC[A-Za-z0-9_-]{22})/,
    /<link\b[^>]*\brel=["']canonical["'][^>]*\bhref=["']https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})["']/i,
    /<link\b[^>]*\bhref=["']https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})["'][^>]*\brel=["']canonical["']/i,
    /https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{22})/,
    /"(?:externalId|channelId|browseId)"\s*:\s*"(UC[A-Za-z0-9_-]{22})"/,
    /(?:\\\/|\\u002f)channel(?:\\\/|\\u002f)(UC[A-Za-z0-9_-]{22})/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(html);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export function checkYouTubeUploadPath(
  rawPath: string,
  allowedRoots?: string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const checked = checkPath(rawPath, allowedRoots, "google");
  const forbiddenRoots = new Set<string>([opsHome(), join(homedir(), ".ops")]);
  if (env.OPS_HOME?.trim()) forbiddenRoots.add(env.OPS_HOME.trim());

  let realChecked: string | undefined;
  if (existsSync(checked)) {
    try {
      realChecked = realpathSync(checked);
    } catch {
      throw new ToolError(`path contains a broken symlink: ${checked}`);
    }
  }

  for (const root of forbiddenRoots) {
    if (isWithinRoot(checked, root)) {
      throw new ToolError("path must not be under the ops home directory");
    }
    if (realChecked) {
      let realRoot = root;
      if (existsSync(root)) {
        try {
          realRoot = realpathSync(root);
        } catch {
          realRoot = root;
        }
      }
      if (isWithinRoot(realChecked, realRoot)) {
        throw new ToolError("path must not be under the ops home directory");
      }
    }
  }
  return checked;
}

function detectThumbnailMimeType(header: Uint8Array): "image/png" | "image/jpeg" | null {
  if (
    header.byteLength >= 8 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47 &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return "image/png";
  }
  if (header.byteLength >= 4 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "image/jpeg";
  }
  return null;
}

function formatApiPublicChannel(
  item: PublicChannelItem,
  source: "youtube_api_key" | "youtube_oauth",
) {
  const id = item.id ?? "";
  return {
    mode: "public" as const,
    source,
    channelId: id,
    ...(item.snippet?.title ? { title: item.snippet.title } : {}),
    ...(item.snippet?.customUrl ? { handle: item.snippet.customUrl } : {}),
    ...(item.snippet?.description ? { description: item.snippet.description.slice(0, 500) } : {}),
    ...(item.snippet?.publishedAt ? { publishedAt: item.snippet.publishedAt } : {}),
    channelUrl: `${publicYouTubeOrigin}/channel/${id}`,
    ...(item.statistics
      ? {
          statistics: {
            ...(item.statistics.subscriberCount !== undefined
              ? { subscriberCount: item.statistics.subscriberCount }
              : {}),
            ...(item.statistics.videoCount !== undefined
              ? { videoCount: item.statistics.videoCount }
              : {}),
            ...(item.statistics.viewCount !== undefined
              ? { viewCount: item.statistics.viewCount }
              : {}),
          },
        }
      : {}),
  };
}

/** Public read-only YouTube channel lookup by `@handle` or `UC...` channel ID (no upload OAuth required). */
export async function lookupPublicYouTubeChannel(
  selector: { handle?: string; channelId?: string },
  options: {
    env?: NodeJS.ProcessEnv;
    fetchImpl?: typeof fetch;
  } = {},
) {
  const env = options.env ?? process.env;
  const request = options.fetchImpl ?? fetch;
  const handle = selector.handle ? normalizeHandle(selector.handle) : undefined;
  const channelId = selector.channelId ? normalizeChannelId(selector.channelId) : undefined;
  if (!handle && !channelId) {
    throw new ToolError(
      "Provide either `handle` or `channelId` for public YouTube channel lookup.",
    );
  }

  const apiKey = env.YOUTUBE_API_KEY?.trim();
  const queryParam = channelId
    ? `id=${encodeURIComponent(channelId)}`
    : `forHandle=${encodeURIComponent(handle?.slice(1) ?? "")}`;

  if (apiKey) {
    const url = `${api}channels?part=snippet,statistics&${queryParam}&key=${encodeURIComponent(apiKey)}`;
    const response = await request(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new ToolError("YouTube public API connection interrupted.");
    });
    if (!response.ok) {
      const rawBody = await readBoundedErrorBody(response);
      throw new ToolError(formatYouTubeApiError(response.status, rawBody));
    }
    const payload = (await response.json()) as { items?: PublicChannelItem[] };
    const item = payload.items?.[0];
    if (!item?.id) {
      throw new ToolError(`No public YouTube channel found for ${channelId ?? handle}.`);
    }
    return formatApiPublicChannel(item, "youtube_api_key");
  }

  if (readYouTubeCredentials(env)) {
    const token = await ensureYouTubeAccessToken({ env });
    const response = await request(`${api}channels?part=snippet,statistics&${queryParam}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new ToolError("YouTube connection interrupted.");
    });
    if (!response.ok) {
      const rawBody = await readBoundedErrorBody(response);
      throw new ToolError(formatYouTubeApiError(response.status, rawBody));
    }
    const payload = (await response.json()) as { items?: PublicChannelItem[] };
    const item = payload.items?.[0];
    if (!item?.id) {
      throw new ToolError(`No public YouTube channel found for ${channelId ?? handle}.`);
    }
    return formatApiPublicChannel(item, "youtube_oauth");
  }

  if (channelId) {
    const feedUrl = `${publicYouTubeOrigin}/feeds/videos.xml?channel_id=${encodeURIComponent(channelId)}`;
    const response = await request(feedUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    }).catch(() => {
      throw new ToolError("YouTube public feed connection interrupted.");
    });
    if (response.status === 404) {
      throw new ToolError(`Public YouTube channel ${channelId} was not found.`);
    }
    if (!response.ok) {
      throw new ToolError(`YouTube public feed returned HTTP ${response.status}.`);
    }
    const xml = await readBoundedErrorBody(response, MAX_PUBLIC_BODY_BYTES);
    return parseAtomFeed(xml, channelId);
  }

  const cleanHandle = handle?.slice(1) ?? "";
  const pageHeaders = {
    Accept: "text/html,application/xhtml+xml",
    "Accept-Language": "en-US,en;q=0.9",
    Cookie: "SOCS=CAI; CONSENT=YES+",
  };
  const pageUrl = `${publicYouTubeOrigin}/@${encodeURIComponent(cleanHandle)}`;
  let response = await request(pageUrl, {
    redirect: "manual",
    headers: pageHeaders,
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new ToolError("YouTube public handle lookup connection interrupted.");
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (location) {
      const directChannelMatch = /\/channel\/(UC[A-Za-z0-9_-]{22})(?:[/?#]|$)/.exec(location);
      if (directChannelMatch?.[1]) {
        const redirectedId = directChannelMatch[1];
        return {
          mode: "public" as const,
          source: "public_page" as const,
          channelId: redirectedId,
          handle,
          channelUrl: `${publicYouTubeOrigin}/channel/${redirectedId}`,
        };
      }
      if (URL.canParse(location, publicYouTubeOrigin)) {
        const target = new URL(location, publicYouTubeOrigin);
        if (target.origin === publicYouTubeOrigin && !target.username && !target.password) {
          response = await request(target.href, {
            redirect: "manual",
            headers: pageHeaders,
            signal: AbortSignal.timeout(30_000),
          }).catch(() => {
            throw new ToolError("YouTube public handle lookup connection interrupted.");
          });
        }
      }
    }
  }
  if (response.status === 404) {
    throw new ToolError(`Public YouTube channel ${handle} was not found.`);
  }
  if (!response.ok) {
    throw new ToolError(
      `YouTube public handle lookup returned HTTP ${response.status}. Set YOUTUBE_API_KEY or pass a UC... channelId for direct public feed lookup.`,
    );
  }
  const html = await readBoundedErrorBody(response, MAX_HANDLE_HTML_BYTES);
  const discoveredId = extractChannelIdFromHandleHtml(html);
  if (!discoveredId) {
    throw new ToolError(
      `Could not extract a channel ID from ${handle}. Set YOUTUBE_API_KEY or pass a UC... channelId directly.`,
    );
  }
  const title = extractMetaContent(html, "property", "og:title");
  const description = extractMetaContent(html, "name", "description");
  return {
    mode: "public" as const,
    source: "public_page" as const,
    channelId: discoveredId,
    handle,
    ...(title ? { title } : {}),
    ...(description ? { description: description.slice(0, 500) } : {}),
    channelUrl: `${publicYouTubeOrigin}/channel/${discoveredId}`,
  };
}

/** Return YouTube OAuth readiness or, when connected, verify and return the authenticated channel. */
export async function youtubeChannelReadiness(
  options: { env?: NodeJS.ProcessEnv; nowMs?: () => number; fetchImpl?: typeof fetch } = {},
) {
  const env = options.env ?? process.env;
  const status = getYouTubeAuthStatus(env, options.nowMs);
  if (!status.connected) {
    return {
      connected: false,
      credentialsPath: status.credentialsPath,
      publicApiKeyConfigured: status.publicApiKeyConfigured,
      publicLookupAvailable: true,
      setupCommand: "ops google youtube-login",
      hint: 'YouTube OAuth is not connected. Pass `handle` (e.g. "@channel") or `channelId` ("UC...") to google_youtube_channel for public read-only channel discovery without upload authorization, or run `ops google youtube-login` (reuses gogcli\'s stored OAuth client, or pass `--client-file <path>`; add `--readonly` for read-only OAuth scope).',
    };
  }
  let token: string;
  try {
    token = await ensureYouTubeAccessToken({
      env,
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/invalid_grant|expired or was revoked/i.test(msg)) {
      return {
        connected: false,
        expired: true,
        credentialsPath: status.credentialsPath,
        publicApiKeyConfigured: status.publicApiKeyConfigured,
        publicLookupAvailable: true,
        setupCommand: "ops google youtube-login",
        reason: msg,
        hint: 'YouTube OAuth session expired or was revoked (Google Cloud "Testing" OAuth apps expire refresh tokens after 7 days). Run `ops google youtube-login` (or `ops google login <email> --with-youtube --force-consent`, and click "Publish app" under Google Cloud Console -> OAuth consent screen -> Audience), or pass `handle` (e.g. "@channel") / `channelId` ("UC...") to google_youtube_channel for zero-credential public lookup.',
      };
    }
    throw err;
  }
  const client = clientFor(
    (forceRefresh) =>
      forceRefresh
        ? ensureYouTubeAccessToken({
            forceRefresh: true,
            env,
            ...(options.nowMs ? { nowMs: options.nowMs } : {}),
          })
        : Promise.resolve(token),
    options.fetchImpl ?? fetch,
  );
  const resolved = await client.channel();
  return {
    connected: true,
    ...resolved,
    scopes: status.scopes,
    hasRefreshToken: status.hasRefreshToken,
    ...(status.expiresAt ? { expiresAt: status.expiresAt } : {}),
    canRead: status.canRead,
    canUpload: status.canUpload,
    publicApiKeyConfigured: status.publicApiKeyConfigured,
  };
}

export interface InspectYouTubeVideoOptions {
  waitForProcessing?: boolean | undefined;
  timeoutSec?: number | undefined;
  pollIntervalMs?: number | undefined;
  nowMs?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

interface ThumbnailItemVariant {
  url?: string;
  width?: number;
  height?: number;
}

interface ThumbnailSetResponse {
  items?: Array<Record<string, ThumbnailItemVariant>>;
}

function videoNotFoundMessage(videoId: string): string {
  return `YouTube video ${videoId} was not found or is unavailable (it may have been deleted in YouTube Studio).`;
}

export function clientFor(access: AccessTokenProvider, request: typeof fetch) {
  async function resolveToken(forceRefresh: boolean): Promise<string> {
    return typeof access === "function" ? access(forceRefresh) : access;
  }

  async function send(
    url: string,
    init: RequestInit = {},
    chunk = false,
    retriedAuth = false,
  ): Promise<Response> {
    const token = await resolveToken(retriedAuth);
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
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
    if (response.status === 401 && !retriedAuth && typeof access === "function") {
      await response.body?.cancel();
      return send(url, init, chunk, true);
    }
    if (!response.ok && !(chunk && response.status === 308)) {
      const rawBody = await readBoundedErrorBody(response);
      throw new ToolError(formatYouTubeApiError(response.status, rawBody));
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
  async function fetchOwnedVideo(
    channelId: string,
    videoId: string,
  ): Promise<Resource & { status: NonNullable<Resource["status"]> }> {
    const [video] = await list(`videos?part=snippet,status&id=${encodeURIComponent(videoId)}`);
    if (!video || video.id !== videoId) {
      throw new ToolError(videoNotFoundMessage(videoId));
    }
    if (video.snippet.channelId !== channelId) {
      throw new ToolError("Video does not belong to the selected YouTube channel");
    }
    if (!video.status) {
      throw new ToolError(videoNotFoundMessage(videoId));
    }
    return video as Resource & { status: NonNullable<Resource["status"]> };
  }
  async function inspect(
    channelId: string,
    videoId: string,
    options: InspectYouTubeVideoOptions = {},
  ) {
    const wait = options.waitForProcessing === true;
    const timeoutSec = options.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC;
    if (
      !Number.isFinite(timeoutSec) ||
      timeoutSec < MIN_WAIT_TIMEOUT_SEC ||
      timeoutSec > MAX_WAIT_TIMEOUT_SEC
    ) {
      throw new ToolError(
        `timeoutSec must be between ${MIN_WAIT_TIMEOUT_SEC} and ${MAX_WAIT_TIMEOUT_SEC} seconds`,
      );
    }
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const now = options.nowMs ?? Date.now;
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

    await channel(channelId);
    const deadline = now() + timeoutSec * 1_000;
    let video = await fetchOwnedVideo(channelId, videoId);
    let timedOut = false;

    while (wait && video.status.uploadStatus === "uploaded") {
      const remainingMs = deadline - now();
      if (remainingMs <= 0) {
        timedOut = true;
        break;
      }
      await sleep(Math.min(pollIntervalMs, remainingMs));
      video = await fetchOwnedVideo(channelId, videoId);
      if (video.status.uploadStatus === "uploaded" && deadline - now() <= 0) {
        timedOut = true;
        break;
      }
    }

    const tracks = await list(`captions?part=snippet&videoId=${encodeURIComponent(videoId)}`);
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
      ...(wait ? { timedOut } : {}),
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
      visibility: "public" | "unlisted" | "private",
      languages: string[],
    ) {
      const { status, tracks } = await inspect(channelId, videoId);
      if (status.publishAt) {
        throw new ToolError("Visibility change requires an unscheduled video");
      }
      if (visibility !== "private") {
        if (status.uploadStatus !== "processed") {
          throw new ToolError("Release requires a processed video");
        }
        for (const lang of languages) {
          if (
            !tracks.some(
              (t) =>
                t.language === lang &&
                t.kind === "standard" &&
                t.status === "serving" &&
                t.draft === false,
            )
          ) {
            throw new ToolError(`Missing ready caption track for ${lang}`);
          }
        }
      }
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
    async thumbnail(
      channelId: string,
      videoId: string,
      file: string,
      options: { allowedRoots?: string[] | undefined; env?: NodeJS.ProcessEnv | undefined } = {},
    ) {
      const checkedPath = checkYouTubeUploadPath(file, options.allowedRoots, options.env);
      await channel(channelId);
      await fetchOwnedVideo(channelId, videoId);
      const blob = await openAsBlob(checkedPath);
      if (blob.size === 0 || blob.size > MAX_THUMBNAIL_BYTES) {
        throw new ToolError("Expected a PNG or JPEG thumbnail up to 2 MB");
      }
      const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
      const mimeType = detectThumbnailMimeType(header);
      if (!mimeType) {
        throw new ToolError("Expected a PNG or JPEG thumbnail (invalid magic bytes)");
      }
      const response = await send(
        `${origin}/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
        {
          method: "POST",
          headers: {
            "Content-Type": mimeType,
            "Content-Length": String(blob.size),
          },
          body: blob.slice(0, blob.size, mimeType),
        },
      );
      const payload = (await response.json().catch(() => ({}))) as ThumbnailSetResponse;
      const variants = payload.items?.[0];
      const thumbnailUrl =
        variants?.maxres?.url ??
        variants?.standard?.url ??
        variants?.high?.url ??
        variants?.medium?.url ??
        variants?.default?.url;
      return {
        channelId,
        videoId,
        mimeType,
        bytes: blob.size,
        ...(thumbnailUrl ? { thumbnailUrl } : {}),
        ...(variants ? { thumbnails: variants } : {}),
      };
    },
    async deleteVideo(channelId: string, videoId: string) {
      await channel(channelId);
      const video = await fetchOwnedVideo(channelId, videoId);
      const response = await send(`${api}videos?id=${encodeURIComponent(videoId)}`, {
        method: "DELETE",
      });
      await response.body?.cancel();
      return {
        channelId,
        videoId,
        deleted: true as const,
        ...(video.snippet.title ? { title: video.snippet.title } : {}),
      };
    },
  };
}
