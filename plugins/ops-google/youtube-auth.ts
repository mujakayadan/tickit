import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import { opsHome } from "./lib/core/config.ts";
import { redact } from "./lib/core/redact.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";

export const YOUTUBE_AUTH_URI = "https://accounts.google.com/o/oauth2/v2/auth";
export const YOUTUBE_TOKEN_URI = "https://oauth2.googleapis.com/token";
export const YOUTUBE_DEFAULT_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
export const YOUTUBE_READONLY_SCOPE = "https://www.googleapis.com/auth/youtube.readonly";

export const ALLOWED_YOUTUBE_SCOPES: ReadonlySet<string> = new Set([
  YOUTUBE_DEFAULT_SCOPE,
  YOUTUBE_READONLY_SCOPE,
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube",
]);

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
export const TOKEN_TIMEOUT_MS = 15_000;

export interface DesktopOAuthClient {
  clientId: string;
  clientSecret?: string;
}

export interface YouTubeCredentials {
  version: 1;
  type: "youtube_oauth_desktop";
  clientId: string;
  clientSecret?: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  updatedAt: number;
}

export interface YouTubeLoginSummary {
  storePath: string;
  scopes: string[];
  expiresAt: string;
  hasRefreshToken: boolean;
}

export interface PkceChallenge {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  state: string;
}

export interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number | string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
}

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export type FetchLike = (
  input: string,
  init?: FetchInit,
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  text(): Promise<string>;
}>;

export interface LoopbackCallbackServer {
  port: number;
  redirectUri: string;
  waitForCode: () => Promise<string>;
  close: () => Promise<void>;
}

const refreshInFlight = new Map<string, Promise<YouTubeCredentials>>();

function resolveOpsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPS_HOME?.trim() || opsHome();
}

export function youtubeCredentialsDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOpsHome(env), "google", "youtube");
}

export function youtubeCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(youtubeCredentialsDir(env), "credentials.json");
}

export function youtubeClientPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(youtubeCredentialsDir(env), "client.json");
}

/**
 * Locate gogcli's stored Desktop OAuth client (`credentials.json`) for the active OS.
 * Returns null when called with a minimal isolated env that sets no home/config directory.
 */
export function defaultGogClientPath(
  env: NodeJS.ProcessEnv = process.env,
  osPlatform: NodeJS.Platform = platform(),
): string | null {
  const gogHome = env.GOG_HOME?.trim();
  if (gogHome) return join(gogHome, "credentials.json");

  const home =
    env.HOME?.trim() || env.USERPROFILE?.trim() || (env === process.env ? homedir() : "");
  if (osPlatform === "win32") {
    const base = env.APPDATA?.trim() || (home ? join(home, "AppData", "Roaming") : "");
    return base ? join(base, "gogcli", "credentials.json") : null;
  }
  if (osPlatform === "darwin") {
    return home ? join(home, "Library", "Application Support", "gogcli", "credentials.json") : null;
  }
  const base = env.XDG_CONFIG_HOME?.trim() || (home ? join(home, ".config") : "");
  return base ? join(base, "gogcli", "credentials.json") : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finiteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function safeErrorText(raw: string, secrets: readonly (string | undefined)[] = []): string {
  let masked = raw;
  for (const s of secrets) {
    if (s && s.length >= 6) masked = masked.split(s).join("[REDACTED]");
  }
  return redact(masked);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function constantTimeMatch(candidate: string | null | undefined, expected: string): boolean {
  if (!candidate) return false;
  const a = createHash("sha256").update(candidate).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function getFetch(fetchImpl?: FetchLike): FetchLike {
  return fetchImpl ?? (globalThis.fetch as FetchLike);
}

/** Validate and deduplicate requested YouTube scopes, refusing cloud-platform or non-YouTube scopes. */
export function validateYouTubeScopes(scopes: readonly string[]): string[] {
  const unique = [...new Set(scopes.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) return [YOUTUBE_DEFAULT_SCOPE];
  for (const scope of unique) {
    if (!ALLOWED_YOUTUBE_SCOPES.has(scope)) {
      throw new ToolError(
        `Scope "${scope}" is not allowed for least-privilege YouTube OAuth. Allowed scopes: ${[...ALLOWED_YOUTUBE_SCOPES].join(", ")}.`,
      );
    }
  }
  return unique;
}

/**
 * Parse a Google Desktop OAuth client JSON: either Google Cloud Console's
 * `{ "installed": { "client_id", "client_secret?" } }` or gogcli's flat
 * `{ "client_id", "client_secret?" }` (`credentials.json`). Rejects Web clients.
 */
export function parseDesktopClientJson(raw: string): DesktopOAuthClient {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ToolError("Invalid Google OAuth client JSON file (failed to parse JSON).");
  }
  if (!isRecord(parsed)) {
    throw new ToolError("Invalid Google OAuth client JSON file.");
  }
  if (isRecord(parsed.web) && !isRecord(parsed.installed)) {
    throw new ToolError(
      "Expected a Desktop app OAuth client JSON (`installed`), not a Web application client (`web`). Create a Desktop app OAuth client in Google Cloud Console.",
    );
  }
  const section = isRecord(parsed.installed)
    ? parsed.installed
    : typeof parsed.client_id === "string"
      ? parsed
      : null;
  if (!section) {
    throw new ToolError(
      "Google OAuth client JSON must contain an `installed` Desktop app configuration or top-level `client_id` (gogcli credentials.json).",
    );
  }
  const clientId = strOrEmpty(section.client_id);
  if (!clientId || /\s/.test(clientId)) {
    throw new ToolError("Google Desktop OAuth client JSON is missing a valid `client_id`.");
  }
  const clientSecret = strOrEmpty(section.client_secret) || undefined;
  return clientSecret ? { clientId, clientSecret } : { clientId };
}

export function readDesktopClientFile(filePath: string): DesktopOAuthClient {
  if (!existsSync(filePath)) {
    throw new ToolError(`Google Desktop OAuth client file not found: ${filePath}`);
  }
  return parseDesktopClientJson(readFileSync(filePath, "utf8"));
}

export function writeYouTubeClient(
  client: DesktopOAuthClient,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = youtubeClientPath(env);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.client.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const payload = {
    installed: {
      client_id: client.clientId,
      ...(client.clientSecret ? { client_secret: client.clientSecret } : {}),
    },
  };
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
    return filePath;
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
    throw err;
  }
}

export type StoredYouTubeClientResolution =
  | {
      client: DesktopOAuthClient;
      source: "ops_client" | "ops_credentials" | "gogcli";
      path: string;
    }
  | {
      client: null;
      gogKeyringOnlyPath?: string;
    };

/**
 * Resolve a reusable Desktop OAuth client that includes `client_secret` (required by
 * Google's token endpoint for Desktop apps). Checks `~/.ops/google/youtube/client.json`,
 * existing `~/.ops/google/youtube/credentials.json`, and `gogcli/credentials.json`
 * (skipping keyring-only `gogcli` files that omit `client_secret`).
 */
export function resolveStoredYouTubeClient(
  env: NodeJS.ProcessEnv = process.env,
  osPlatform: NodeJS.Platform = platform(),
): StoredYouTubeClientResolution {
  const opsClientPath = youtubeClientPath(env);
  if (existsSync(opsClientPath)) {
    try {
      const client = readDesktopClientFile(opsClientPath);
      if (client.clientSecret) {
        return { client, source: "ops_client", path: opsClientPath };
      }
    } catch {
      /* ignore malformed cached client; caller will prompt for --client-file */
    }
  }

  try {
    const existingCreds = readYouTubeCredentials(env);
    if (existingCreds?.clientId && existingCreds.clientSecret) {
      return {
        client: {
          clientId: existingCreds.clientId,
          clientSecret: existingCreds.clientSecret,
        },
        source: "ops_credentials",
        path: youtubeCredentialsPath(env),
      };
    }
  } catch {
    /* ignore corrupt credentials store */
  }

  const gogPath = defaultGogClientPath(env, osPlatform);
  if (gogPath && existsSync(gogPath)) {
    try {
      const client = readDesktopClientFile(gogPath);
      if (client.clientSecret) {
        return { client, source: "gogcli", path: gogPath };
      }
      return { client: null, gogKeyringOnlyPath: gogPath };
    } catch {
      /* ignore unreadable gogcli file */
    }
  }

  return { client: null };
}

export function readYouTubeCredentials(
  env: NodeJS.ProcessEnv = process.env,
): YouTubeCredentials | null {
  const filePath = youtubeCredentialsPath(env);
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ToolError(
      `Invalid YouTube credentials store at ${filePath}. Re-run \`ops google youtube-login\` (see google-setup).`,
    );
  }
  if (!isRecord(parsed)) {
    throw new ToolError(
      `Invalid YouTube credentials store at ${filePath}. Re-run \`ops google youtube-login\` (see google-setup).`,
    );
  }
  const clientId = strOrEmpty(parsed.clientId);
  const accessToken = strOrEmpty(parsed.accessToken);
  const refreshToken = strOrEmpty(parsed.refreshToken);
  if (!clientId || (!accessToken && !refreshToken)) {
    throw new ToolError(
      `Incomplete YouTube credentials store at ${filePath}. Re-run \`ops google youtube-login\` (see google-setup).`,
    );
  }
  const clientSecret = strOrEmpty(parsed.clientSecret) || undefined;
  const rawScopes = Array.isArray(parsed.scopes)
    ? parsed.scopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [YOUTUBE_DEFAULT_SCOPE];
  return {
    version: 1,
    type: "youtube_oauth_desktop",
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    scopes: rawScopes.length > 0 ? rawScopes : [YOUTUBE_DEFAULT_SCOPE],
    accessToken,
    refreshToken,
    expiresAt: finiteNumber(parsed.expiresAt, 0),
    updatedAt: finiteNumber(parsed.updatedAt, 0),
  };
}

export function writeYouTubeCredentials(
  creds: YouTubeCredentials,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = youtubeCredentialsPath(env);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.credentials.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(creds, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, filePath);
    chmodSync(filePath, 0o600);
    return filePath;
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
    throw err;
  }
}

export function createPkceChallenge(): PkceChallenge {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
    state,
  };
}

export function buildYouTubeAuthorizeUrl(params: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scopes?: readonly string[];
}): string {
  const clientId = params.clientId.trim();
  if (!clientId || /\s/.test(clientId)) {
    throw new ToolError("Invalid Google OAuth clientId.");
  }
  const scopes = validateYouTubeScopes(params.scopes ?? [YOUTUBE_DEFAULT_SCOPE]);
  const url = new URL(YOUTUBE_AUTH_URI);
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent select_account");
  url.searchParams.set("include_granted_scopes", "false");
  return url.toString();
}

export async function startLoopbackCallbackServer(options: {
  expectedState: string;
  timeoutMs?: number;
  onCode?: (code: string) => Promise<void>;
}): Promise<LoopbackCallbackServer> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  let settled = false;
  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  codePromise.catch(() => undefined);

  let timer: NodeJS.Timeout | undefined;
  let boundPort = 0;

  const sendHtml = (
    res: import("node:http").ServerResponse,
    status: number,
    html: string,
    onDone?: () => void,
  ): void => {
    if (res.writableEnded) {
      onDone?.();
      return;
    }
    res.statusCode = status;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(html, () => onDone?.());
  };

  const server = createServer((req, res) => {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      sendHtml(res, 405, "<html><body><p>Method not allowed.</p></body></html>");
      return;
    }

    const host = req.headers.host?.toLowerCase();
    if (!host || (host !== `127.0.0.1:${boundPort}` && host !== `localhost:${boundPort}`)) {
      sendHtml(res, 403, "<html><body><p>Invalid host.</p></body></html>");
      return;
    }

    const url = new URL(req.url ?? "/", `http://127.0.0.1:${boundPort}`);
    if (url.pathname === "/favicon.ico") {
      res.statusCode = 204;
      res.end();
      return;
    }
    if (url.pathname !== "/") {
      sendHtml(res, 404, "<html><body><p>Not found.</p></body></html>");
      return;
    }

    const state = url.searchParams.get("state");
    if (!constantTimeMatch(state, options.expectedState)) {
      sendHtml(res, 403, "<html><body><p>Invalid or missing OAuth state.</p></body></html>");
      return;
    }

    if (settled) {
      sendHtml(res, 409, "<html><body><p>Authorization already completed.</p></body></html>");
      return;
    }

    const error = url.searchParams.get("error");
    const errorDescription = url.searchParams.get("error_description") ?? error;
    if (error) {
      settled = true;
      if (timer) clearTimeout(timer);
      const safeMsg = escapeHtml(errorDescription || "Authorization failed.");
      sendHtml(
        res,
        200,
        `<html><body><p>YouTube sign-in failed.</p><p>${safeMsg}</p></body></html>`,
        () => rejectCode(new Error(errorDescription || error)),
      );
      return;
    }

    const code = url.searchParams.get("code")?.trim();
    if (!code) {
      sendHtml(res, 400, "<html><body><p>Missing authorization code.</p></body></html>");
      return;
    }

    settled = true;
    if (timer) clearTimeout(timer);

    if (!options.onCode) {
      sendHtml(
        res,
        200,
        "<html><body><p><b>YouTube authorization succeeded for ops-google.</b></p><p>You can close this window.</p></body></html>",
        () => resolveCode(code),
      );
      return;
    }

    void options.onCode(code).then(
      () => {
        sendHtml(
          res,
          200,
          "<html><body><p><b>YouTube authorization succeeded for ops-google.</b></p><p>You can close this window.</p></body></html>",
          () => resolveCode(code),
        );
      },
      (err: unknown) => {
        const failure = err instanceof Error ? err : new Error(String(err));
        const safeMsg = escapeHtml(redact(failure.message));
        sendHtml(
          res,
          500,
          `<html><body><p><b>YouTube sign-in failed.</b></p><p>${safeMsg}</p><p>Check your terminal for details.</p></body></html>`,
          () => rejectCode(failure),
        );
      },
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw new Error("Could not bind 127.0.0.1 for YouTube OAuth callback.");
  }
  boundPort = addr.port;
  const redirectUri = `http://127.0.0.1:${boundPort}`;

  const close = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    if (!settled) {
      settled = true;
      rejectCode(new Error("YouTube browser login cancelled."));
    }
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    server.closeAllConnections?.();
    server.close();
    rejectCode(
      new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for YouTube OAuth login.`,
      ),
    );
  }, timeoutMs);
  timer.unref?.();

  return {
    port: boundPort,
    redirectUri,
    waitForCode: () => codePromise,
    close,
  };
}

async function postGoogleToken(
  form: Record<string, string>,
  secrets: readonly (string | undefined)[],
  fetchImpl?: FetchLike,
): Promise<{ status: number; ok: boolean; data: OAuthTokenResponse; rawText: string }> {
  const doFetch = getFetch(fetchImpl);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await doFetch(YOUTUBE_TOKEN_URI, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ToolError(
      `Google OAuth token request failed: ${safeErrorText((err as Error).message, secrets)}`,
    );
  }
  const rawText = await res.text();
  let data: OAuthTokenResponse = {};
  if (rawText.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (isRecord(parsed)) data = parsed as OAuthTokenResponse;
    } catch {
      /* handled below */
    }
  }
  return { status: res.status, ok: res.ok, data, rawText };
}

export async function exchangeYouTubeCode(params: {
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetchImpl?: FetchLike;
}): Promise<OAuthTokenResponse> {
  const form: Record<string, string> = {
    client_id: params.clientId,
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  };
  if (params.clientSecret) {
    form.client_secret = params.clientSecret;
  }
  const secrets = [params.code, params.codeVerifier, params.clientSecret];
  const res = await postGoogleToken(form, secrets, params.fetchImpl);
  if (!res.ok || res.data.error || !res.data.access_token) {
    const code = res.data.error ? `${res.data.error}: ` : "";
    const detail = res.data.error_description || res.rawText.slice(0, 300) || `HTTP ${res.status}`;
    throw new ToolError(
      `Google YouTube OAuth code exchange failed (${code}${safeErrorText(detail, secrets)})`,
    );
  }
  return res.data;
}

export async function loginYouTubeDesktop(options: {
  client: DesktopOAuthClient;
  scopes?: readonly string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  onAuthorizeUrl: (url: string) => void | Promise<void>;
}): Promise<YouTubeLoginSummary> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const scopes = validateYouTubeScopes(options.scopes ?? [YOUTUBE_DEFAULT_SCOPE]);
  const pkce = createPkceChallenge();
  let redirectUri = "";
  let summary: YouTubeLoginSummary | undefined;

  const server = await startLoopbackCallbackServer({
    expectedState: pkce.state,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    onCode: async (code) => {
      const token = await exchangeYouTubeCode({
        clientId: options.client.clientId,
        ...(options.client.clientSecret ? { clientSecret: options.client.clientSecret } : {}),
        code,
        redirectUri,
        codeVerifier: pkce.codeVerifier,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      const accessToken = token.access_token?.trim();
      const refreshToken = token.refresh_token?.trim() ?? "";
      if (!accessToken) {
        throw new ToolError("Google OAuth token response did not include an access_token.");
      }
      if (!refreshToken) {
        throw new ToolError(
          "Google OAuth did not return a refresh_token. Revoke prior consent for this app at https://myaccount.google.com/permissions and run YouTube login again.",
        );
      }
      const now = nowMs();
      const expiresIn = finiteNumber(token.expires_in, 3600);
      const grantedScopes = token.scope ? token.scope.split(/\s+/).filter(Boolean) : [...scopes];
      const creds: YouTubeCredentials = {
        version: 1,
        type: "youtube_oauth_desktop",
        clientId: options.client.clientId,
        ...(options.client.clientSecret ? { clientSecret: options.client.clientSecret } : {}),
        scopes: grantedScopes,
        accessToken,
        refreshToken,
        expiresAt: now + Math.max(60, expiresIn) * 1000,
        updatedAt: now,
      };
      const storePath = writeYouTubeCredentials(creds, env);
      summary = {
        storePath,
        scopes: creds.scopes,
        expiresAt: new Date(creds.expiresAt).toISOString(),
        hasRefreshToken: true,
      };
    },
  });
  redirectUri = server.redirectUri;

  try {
    const authUrl = buildYouTubeAuthorizeUrl({
      clientId: options.client.clientId,
      redirectUri,
      codeChallenge: pkce.codeChallenge,
      state: pkce.state,
      scopes,
    });
    await options.onAuthorizeUrl(authUrl);
    await server.waitForCode();
    if (!summary) {
      throw new ToolError("YouTube OAuth login did not complete.");
    }
    return summary;
  } finally {
    await server.close();
  }
}

function isTokenUsable(creds: YouTubeCredentials, nowMs: number): boolean {
  return Boolean(creds.accessToken) && creds.expiresAt - nowMs > TOKEN_EXPIRY_BUFFER_MS;
}

const RELOGIN_HINT = "Re-run `ops google youtube-login` (see google-setup).";

export async function refreshYouTubeCredentials(
  options: {
    force?: boolean;
    env?: NodeJS.ProcessEnv;
    nowMs?: () => number;
    fetchImpl?: FetchLike;
  } = {},
): Promise<YouTubeCredentials> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const key = youtubeCredentialsPath(env);

  const existing = refreshInFlight.get(key);
  if (existing) return existing;

  const run = (async (): Promise<YouTubeCredentials> => {
    const current = readYouTubeCredentials(env);
    if (!current) {
      throw new ToolError(`YouTube is not connected. ${RELOGIN_HINT}`);
    }
    const tNow = nowMs();
    if (!options.force && isTokenUsable(current, tNow)) {
      return current;
    }
    if (!current.refreshToken) {
      throw new ToolError(
        `YouTube OAuth session expired and has no refresh token. ${RELOGIN_HINT}`,
      );
    }

    const form: Record<string, string> = {
      client_id: current.clientId,
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
    };
    if (current.clientSecret) {
      form.client_secret = current.clientSecret;
    }
    const secrets = [current.accessToken, current.refreshToken, current.clientSecret];
    const tokenRes = await postGoogleToken(form, secrets, options.fetchImpl);

    if (!tokenRes.ok || tokenRes.data.error || !tokenRes.data.access_token) {
      const diskAfterError = readYouTubeCredentials(env);
      if (
        diskAfterError &&
        diskAfterError.updatedAt > current.updatedAt &&
        isTokenUsable(diskAfterError, nowMs())
      ) {
        return diskAfterError;
      }
      const errCode = tokenRes.data.error || `HTTP ${tokenRes.status}`;
      const detail = tokenRes.data.error_description
        ? `: ${safeErrorText(tokenRes.data.error_description, secrets)}`
        : "";
      throw new ToolError(
        `YouTube OAuth session expired or was revoked (${errCode}${detail}). ${RELOGIN_HINT}`,
      );
    }

    const updatedAt = nowMs();
    const expiresInSec = finiteNumber(tokenRes.data.expires_in, 3600);
    const rotatedRefresh = tokenRes.data.refresh_token?.trim() || current.refreshToken;
    const grantedScopes = tokenRes.data.scope
      ? tokenRes.data.scope.split(/\s+/).filter(Boolean)
      : current.scopes;

    const latest = readYouTubeCredentials(env) ?? current;
    const updated: YouTubeCredentials = {
      ...latest,
      accessToken: tokenRes.data.access_token.trim(),
      refreshToken: rotatedRefresh,
      scopes: grantedScopes,
      expiresAt: updatedAt + Math.max(60, expiresInSec) * 1000,
      updatedAt,
    };
    writeYouTubeCredentials(updated, env);
    return updated;
  })().finally(() => {
    refreshInFlight.delete(key);
  });

  refreshInFlight.set(key, run);
  return run;
}

export async function ensureYouTubeAccessToken(
  options: {
    forceRefresh?: boolean;
    env?: NodeJS.ProcessEnv;
    nowMs?: () => number;
    fetchImpl?: FetchLike;
  } = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const current = readYouTubeCredentials(env);
  if (!current) {
    throw new ToolError(`YouTube is not connected. ${RELOGIN_HINT}`);
  }
  if (!options.forceRefresh && isTokenUsable(current, nowMs())) {
    return current.accessToken;
  }
  const refreshed = await refreshYouTubeCredentials({
    force: Boolean(options.forceRefresh),
    env,
    nowMs,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  return refreshed.accessToken;
}

export interface YouTubeAuthStatus {
  connected: boolean;
  credentialsPath: string;
  scopes: string[];
  hasRefreshToken: boolean;
  expiresAt?: string;
  expired?: boolean;
  canRead: boolean;
  canUpload: boolean;
  publicApiKeyConfigured: boolean;
}

const UPLOAD_SCOPES: ReadonlySet<string> = new Set([
  YOUTUBE_DEFAULT_SCOPE,
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube",
]);

/** Inspect local YouTube OAuth and public API key readiness without throwing when disconnected. */
export function getYouTubeAuthStatus(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: () => number = () => Date.now(),
): YouTubeAuthStatus {
  const credentialsPath = youtubeCredentialsPath(env);
  const publicApiKeyConfigured = Boolean(env.YOUTUBE_API_KEY?.trim());
  const creds = readYouTubeCredentials(env);
  if (!creds) {
    return {
      connected: false,
      credentialsPath,
      scopes: [],
      hasRefreshToken: false,
      canRead: false,
      canUpload: false,
      publicApiKeyConfigured,
    };
  }
  const expired = creds.expiresAt > 0 && creds.expiresAt <= nowMs();
  const canUpload = creds.scopes.some((scope) => UPLOAD_SCOPES.has(scope));
  const canRead =
    canUpload ||
    creds.scopes.includes(YOUTUBE_READONLY_SCOPE) ||
    creds.scopes.includes(YOUTUBE_DEFAULT_SCOPE);
  return {
    connected: true,
    credentialsPath,
    scopes: creds.scopes,
    hasRefreshToken: Boolean(creds.refreshToken),
    ...(creds.expiresAt > 0 ? { expiresAt: new Date(creds.expiresAt).toISOString() } : {}),
    expired,
    canRead,
    canUpload,
    publicApiKeyConfigured,
  };
}
