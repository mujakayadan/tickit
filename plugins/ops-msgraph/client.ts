import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { opsHome, tierCredentials } from "./lib/core/config.ts";
import { redact } from "./lib/core/redact.ts";
import { pick, ToolError } from "./lib/core/schema-helpers.ts";
import type { JsonObject, ToolContext } from "./lib/core/types.ts";

export const GRAPH_ORIGIN = "https://graph.microsoft.com";
export const GRAPH_BASE = `${GRAPH_ORIGIN}/v1.0`;
export const LOGIN_ORIGIN = "https://login.microsoftonline.com";
export const DEFAULT_TENANT = "common";
export const DEFAULT_SCOPES = [
  `${GRAPH_ORIGIN}/.default`,
  "openid",
  "profile",
  "offline_access",
] as const;
const OIDC_SCOPES = new Set(["openid", "profile", "email", "offline_access"]);

/**
 * Strip `/.default` when resource-specific scopes are also present.
 * Microsoft's `/token` response echoes both, and sending both on `refresh_token`
 * fails with AADSTS70011.
 */
export function normalizeOAuthScopes(scopes: readonly string[]): string[] {
  const unique = [...new Set(scopes.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) return [...DEFAULT_SCOPES];
  const isDefault = (s: string) => s === ".default" || s.endsWith("/.default");
  const hasDefault = unique.some(isDefault);
  const hasSpecific = unique.some((s) => !isDefault(s) && !OIDC_SCOPES.has(s));
  if (!hasDefault || !hasSpecific) return unique;
  const filtered = unique.filter((s) => !isDefault(s));
  if (!filtered.includes("offline_access")) filtered.push("offline_access");
  return filtered;
}

export const TOKEN_EXPIRY_BUFFER_MS = 5 * 60 * 1000;
export const TOKEN_TIMEOUT_MS = 15_000;
export const GRAPH_TIMEOUT_MS = 30_000;
export const ATTACHMENT_SIMPLE_MAX_BYTES = 3 * 1024 * 1024;
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
export const ATTACHMENT_MAX_COUNT = 10;
export const ATTACHMENT_CHUNK_BYTES = 3 * 1024 * 1024;
export const ATTACHMENT_UPLOAD_TIMEOUT_MS = 120_000;
export const CONTENT_ID_PATTERN = "^[A-Za-z0-9._@-]{1,128}$";
const CONTENT_ID_RE = new RegExp(CONTENT_ID_PATTERN);

const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;
const APP_ID_RE = /^[A-Za-z0-9._-]{8,128}$/;

export type MsgraphAuthType = "browser" | "deviceCode";
export type GraphMethod = "get" | "post" | "patch" | "put" | "delete";
export type GraphQuery = Record<string, string | number | undefined>;

export interface GraphRequest {
  method?: GraphMethod;
  path: string;
  query?: GraphQuery;
  body?: JsonObject;
  headers?: Record<string, string>;
}

export interface MsgraphConnection {
  name: string;
  active: boolean;
  authType: MsgraphAuthType;
  appId: string;
  tenant: string;
  identityName: string;
  identityId: string;
  identityTenantId: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  updatedAt: number;
}

export interface MsgraphConnectionsStore {
  version: 1;
  defaultAppId?: string;
  defaultTenant?: string;
  connections: MsgraphConnection[];
}

export interface MsgraphConnectionSummary {
  name: string;
  active: boolean;
  connectedAs: string;
  authType: MsgraphAuthType;
  appId: string;
  tenant: string;
  expiresAt: string;
  expiresInSeconds: number;
  accessTokenExpired: boolean;
  hasRefreshToken: boolean;
}

export interface MsgraphStatus {
  ready: boolean;
  storePath: string;
  defaultAppId: string | null;
  defaultTenant: string | null;
  activeConnection: string | null;
  connectedAs: string | null;
  appId: string | null;
  tenant: string | null;
  authType: MsgraphAuthType | null;
  expiresAt: string | null;
  expiresInSeconds: number | null;
  accessTokenExpired: boolean;
  hasRefreshToken: boolean;
  connections: MsgraphConnectionSummary[];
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
  id_token?: string;
  expires_in?: number | string;
  scope?: string;
  token_type?: string;
  error?: string;
  error_description?: string;
  error_codes?: number[];
}

export interface DeviceCodeResponse {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
  verification_url?: string;
  expires_in?: number;
  interval?: number;
  message?: string;
  error?: string;
  error_description?: string;
}

export interface FetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  signal?: AbortSignal;
}

export type FetchLike = (
  input: string,
  init?: FetchInit,
) => Promise<{
  ok: boolean;
  status: number;
  statusText?: string;
  headers?: Pick<Headers, "get">;
  text(): Promise<string>;
}>;

export interface GraphCallOptions {
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface AttachmentUploadFile {
  path: string;
  name: string;
  size: number;
  contentType?: string;
  isInline?: boolean;
  contentId?: string;
}

export function validateContentId(raw: string, field = "contentId"): string {
  if (!CONTENT_ID_RE.test(raw)) {
    throw new ToolError(
      `${field} must be a safe Content-ID slug matching ${CONTENT_ID_PATTERN} (no angle brackets, spaces, or control characters)`,
    );
  }
  return raw;
}

const refreshInFlight = new Map<string, Promise<MsgraphConnection>>();

function resolveOpsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPS_HOME?.trim() || opsHome();
}

export function msgraphDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOpsHome(env), "msgraph");
}

export function msgraphStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(msgraphDir(env), "connections.json");
}

function getFetch(fetchImpl?: FetchLike): FetchLike {
  return fetchImpl ?? (globalThis.fetch as FetchLike);
}

function safeErrorText(raw: string, secrets: readonly (string | undefined)[] = []): string {
  let masked = raw;
  for (const s of secrets) {
    if (s && s.length >= 6) masked = masked.split(s).join("[REDACTED]");
  }
  return redact(masked);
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

function normalizeConnection(raw: unknown): MsgraphConnection | null {
  if (!isRecord(raw)) return null;
  const name = strOrEmpty(raw.name);
  const appId = strOrEmpty(raw.appId);
  const accessToken = strOrEmpty(raw.accessToken);
  const refreshToken = strOrEmpty(raw.refreshToken);
  if (!name || !appId || (!accessToken && !refreshToken)) return null;
  const authType: MsgraphAuthType = raw.authType === "deviceCode" ? "deviceCode" : "browser";
  const tenant = normalizeTenant(strOrEmpty(raw.tenant) || DEFAULT_TENANT);
  const scopes = normalizeOAuthScopes(
    Array.isArray(raw.scopes)
      ? raw.scopes.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
      : [...DEFAULT_SCOPES],
  );
  return {
    name,
    active: raw.active === true,
    authType,
    appId,
    tenant,
    identityName: strOrEmpty(raw.identityName),
    identityId: strOrEmpty(raw.identityId),
    identityTenantId: strOrEmpty(raw.identityTenantId),
    scopes,
    accessToken,
    refreshToken,
    expiresAt: finiteNumber(raw.expiresAt, 0),
    updatedAt: finiteNumber(raw.updatedAt, 0),
  };
}

export function readConnectionsStore(
  env: NodeJS.ProcessEnv = process.env,
): MsgraphConnectionsStore {
  const filePath = msgraphStorePath(env);
  if (!existsSync(filePath)) {
    return { version: 1, connections: [] };
  }
  const rawText = readFileSync(filePath, "utf8");
  if (!rawText.trim()) {
    return { version: 1, connections: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ToolError(
      `Invalid Microsoft Graph connections store at ${filePath}. Run \`ops msgraph login\` to recreate it.`,
    );
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.connections)) {
    throw new ToolError(
      `Invalid Microsoft Graph connections store at ${filePath}. Run \`ops msgraph login\` to recreate it.`,
    );
  }
  const connections = parsed.connections
    .map(normalizeConnection)
    .filter((c): c is MsgraphConnection => c !== null);
  const defaultAppId = strOrEmpty(parsed.defaultAppId) || undefined;
  const defaultTenant = strOrEmpty(parsed.defaultTenant)
    ? normalizeTenant(strOrEmpty(parsed.defaultTenant))
    : undefined;
  return {
    version: 1,
    ...(defaultAppId ? { defaultAppId } : {}),
    ...(defaultTenant ? { defaultTenant } : {}),
    connections,
  };
}

export function writeConnectionsStore(
  store: MsgraphConnectionsStore,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = msgraphStorePath(env);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.connections.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, {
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

export function upsertConnection(
  connection: MsgraphConnection,
  env: NodeJS.ProcessEnv = process.env,
): MsgraphConnectionsStore {
  const store = readConnectionsStore(env);
  const filtered = store.connections
    .filter(
      (c) =>
        c.name !== connection.name &&
        !(
          Boolean(connection.identityId) &&
          c.identityId === connection.identityId &&
          c.appId === connection.appId &&
          c.tenant === connection.tenant
        ),
    )
    .map((c) => ({ ...c, active: false }));
  const next: MsgraphConnectionsStore = {
    version: 1,
    defaultAppId: connection.appId,
    defaultTenant: connection.tenant,
    connections: [{ ...connection, active: true }, ...filtered],
  };
  writeConnectionsStore(next, env);
  return next;
}

export function normalizeTenant(raw: string | undefined): string {
  const trimmed = raw?.trim() || DEFAULT_TENANT;
  const mapped = trimmed.toLowerCase() === "organization" ? "organizations" : trimmed;
  if (!TENANT_RE.test(mapped) || mapped.includes("..")) {
    throw new ToolError(`Invalid Microsoft Entra tenant "${trimmed}".`);
  }
  return mapped;
}

export function validateAppId(raw: string): string {
  const trimmed = raw.trim();
  if (!APP_ID_RE.test(trimmed)) {
    throw new ToolError("Invalid Entra application id (--appId).");
  }
  return trimmed;
}

function tierEnvOf(ctx?: Pick<ToolContext, "tier" | "cfg">): Record<string, string> {
  return ctx ? tierCredentials("msgraph", ctx.tier, ctx.cfg).env : {};
}

export function resolveAppId(options?: {
  appId?: string;
  connectionName?: string;
  ctx?: Pick<ToolContext, "tier" | "cfg">;
  env?: NodeJS.ProcessEnv;
}): string | undefined {
  const env = options?.env ?? process.env;
  const tierEnv = tierEnvOf(options?.ctx);
  const store = readConnectionsStore(env);
  const match = options?.connectionName
    ? store.connections.find((c) => c.name === options.connectionName?.trim())
    : undefined;
  const candidate =
    options?.appId?.trim() ||
    tierEnv.OPS_MSGRAPH_CLIENT_ID?.trim() ||
    tierEnv.CLIMICROSOFT365_ENTRAAPPID?.trim() ||
    env.OPS_MSGRAPH_CLIENT_ID?.trim() ||
    env.CLIMICROSOFT365_ENTRAAPPID?.trim() ||
    match?.appId ||
    store.defaultAppId ||
    store.connections.find((c) => c.active)?.appId ||
    store.connections[0]?.appId;
  return candidate ? validateAppId(candidate) : undefined;
}

export function resolveTenant(options?: {
  tenant?: string;
  connectionName?: string;
  ctx?: Pick<ToolContext, "tier" | "cfg">;
  env?: NodeJS.ProcessEnv;
}): string {
  const env = options?.env ?? process.env;
  const tierEnv = tierEnvOf(options?.ctx);
  const store = readConnectionsStore(env);
  const match = options?.connectionName
    ? store.connections.find((c) => c.name === options.connectionName?.trim())
    : undefined;
  return normalizeTenant(
    options?.tenant?.trim() ||
      tierEnv.OPS_MSGRAPH_TENANT?.trim() ||
      tierEnv.CLIMICROSOFT365_TENANT?.trim() ||
      env.OPS_MSGRAPH_TENANT?.trim() ||
      env.CLIMICROSOFT365_TENANT?.trim() ||
      match?.tenant ||
      store.defaultTenant ||
      DEFAULT_TENANT,
  );
}

export function summarizeConnection(
  conn: MsgraphConnection,
  nowMs = Date.now(),
): MsgraphConnectionSummary {
  const expiresInSeconds = Math.floor((conn.expiresAt - nowMs) / 1000);
  return {
    name: conn.name,
    active: conn.active,
    connectedAs: conn.identityName,
    authType: conn.authType,
    appId: conn.appId,
    tenant: conn.tenant,
    expiresAt: new Date(conn.expiresAt).toISOString(),
    expiresInSeconds,
    accessTokenExpired: conn.expiresAt <= nowMs || !conn.accessToken,
    hasRefreshToken: Boolean(conn.refreshToken),
  };
}

function selectActiveConnection(
  store: MsgraphConnectionsStore,
  preferredAccount?: string | null,
): MsgraphConnection {
  if (store.connections.length === 0) {
    throw new ToolError(
      "Microsoft Graph is not signed in. Run `ops msgraph login` (or `node plugins/ops-msgraph/login-browser.ts --connectionName <email>`) and follow the msgraph-setup skill.",
    );
  }
  const preferred = preferredAccount?.trim();
  if (preferred) {
    const found = store.connections.find(
      (c) => c.name === preferred || (c.identityName && c.identityName === preferred),
    );
    if (!found) {
      const names = store.connections.map((c) => c.name).join(", ");
      throw new ToolError(
        `Configured Microsoft Graph account "${preferred}" not found (available: ${names}). Run \`ops msgraph login --connectionName ${preferred}\`.`,
      );
    }
    return found;
  }
  const active =
    store.connections.find((c) => c.active) ??
    (store.connections.length === 1 ? store.connections[0] : undefined);
  if (!active) {
    const names = store.connections.map((c) => c.name).join(", ");
    throw new ToolError(
      `No active Microsoft Graph connection selected (available: ${names}). Call msgraph_connection_use or run \`ops msgraph login\`.`,
    );
  }
  return active;
}

export function msgraphStatus(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): MsgraphStatus {
  const storePath = msgraphStorePath(env);
  const store = readConnectionsStore(env);
  const summaries = store.connections.map((c) => summarizeConnection(c, nowMs));
  const active =
    summaries.find((c) => c.active) ?? (summaries.length === 1 ? summaries[0] : undefined);
  const ready = Boolean(active && (!active.accessTokenExpired || active.hasRefreshToken));
  return {
    ready,
    storePath,
    defaultAppId: store.defaultAppId ?? null,
    defaultTenant: store.defaultTenant ?? null,
    activeConnection: active?.name ?? null,
    connectedAs: active?.connectedAs ?? null,
    appId: active?.appId ?? null,
    tenant: active?.tenant ?? null,
    authType: active?.authType ?? null,
    expiresAt: active?.expiresAt ?? null,
    expiresInSeconds: active?.expiresInSeconds ?? null,
    accessTokenExpired: active ? active.accessTokenExpired : false,
    hasRefreshToken: active ? active.hasRefreshToken : false,
    connections: summaries,
  };
}

export function listConnections(
  _ctx?: Pick<ToolContext, "tier" | "cfg" | "provider">,
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): MsgraphConnectionSummary[] {
  return readConnectionsStore(env).connections.map((c) => summarizeConnection(c, nowMs));
}

export function useConnection(
  name: string,
  _ctx?: Pick<ToolContext, "tier" | "cfg" | "provider">,
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): MsgraphConnectionSummary {
  const target = name.trim();
  const store = readConnectionsStore(env);
  const exists = store.connections.some((c) => c.name === target);
  if (!exists) {
    const available = store.connections.map((c) => c.name).join(", ") || "none";
    throw new ToolError(
      `Microsoft Graph connection "${target}" not found (available: ${available}).`,
    );
  }
  const updated: MsgraphConnectionsStore = {
    ...store,
    connections: store.connections.map((c) => ({ ...c, active: c.name === target })),
  };
  writeConnectionsStore(updated, env);
  const selected = updated.connections.find((c) => c.name === target);
  if (!selected) throw new ToolError(`Microsoft Graph connection "${target}" not found.`);
  return summarizeConnection(selected, nowMs);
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

export function buildAuthorizeUrl(params: {
  appId: string;
  tenant: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scopes?: readonly string[];
  prompt?: string;
}): string {
  const tenant = normalizeTenant(params.tenant);
  const appId = validateAppId(params.appId);
  const url = new URL(`${LOGIN_ORIGIN}/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`);
  url.searchParams.set("client_id", appId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", (params.scopes ?? DEFAULT_SCOPES).join(" "));
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", params.state);
  if (params.prompt !== undefined) {
    url.searchParams.set("prompt", params.prompt);
  } else {
    url.searchParams.set("prompt", "select_account");
  }
  return url.toString();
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

export interface PkceCallbackServer {
  port: number;
  redirectUri: string;
  waitForCode: () => Promise<string>;
  close: () => Promise<void>;
}

export async function startPkceCallbackServer(options: {
  expectedState: string;
  timeoutMs?: number;
}): Promise<PkceCallbackServer> {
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
  ): void => {
    if (res.writableEnded) return;
    res.statusCode = status;
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(html);
  };

  const server = createServer((req, res) => {
    if (req.method !== "GET") {
      res.setHeader("Allow", "GET");
      sendHtml(res, 405, "<html><body><p>Method not allowed.</p></body></html>");
      return;
    }

    const host = req.headers.host?.toLowerCase();
    if (!host || (host !== `localhost:${boundPort}` && host !== `127.0.0.1:${boundPort}`)) {
      sendHtml(res, 403, "<html><body><p>Invalid host.</p></body></html>");
      return;
    }

    const url = new URL(req.url ?? "/", `http://localhost:${boundPort}`);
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
      sendHtml(res, 409, "<html><body><p>Login already completed.</p></body></html>");
      return;
    }

    const error = url.searchParams.get("error");
    const errorDescription = url.searchParams.get("error_description") ?? error;
    if (error) {
      settled = true;
      if (timer) clearTimeout(timer);
      const safeMsg = escapeHtml(errorDescription || "Authorization failed.");
      sendHtml(res, 200, `<html><body><p>Sign-in failed.</p><p>${safeMsg}</p></body></html>`);
      rejectCode(new Error(errorDescription || error));
      return;
    }

    const code = url.searchParams.get("code")?.trim();
    if (!code) {
      sendHtml(res, 400, "<html><body><p>Missing authorization code.</p></body></html>");
      return;
    }

    settled = true;
    if (timer) clearTimeout(timer);
    sendHtml(
      res,
      200,
      "<html><body><p><b>You have logged into ops-msgraph.</b></p><p>You can close this window.</p></body></html>",
    );
    resolveCode(code);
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
    throw new Error("Could not bind localhost for OAuth callback.");
  }
  boundPort = addr.port;
  const redirectUri = `http://localhost:${boundPort}`;

  const close = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    if (!settled) {
      settled = true;
      rejectCode(new Error("Browser login cancelled."));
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
      new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for browser login.`),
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

function decodeJwtClaims(token: string | undefined): Record<string, unknown> {
  if (!token) return {};
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return {};
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function postTokenEndpoint(
  tenant: string,
  form: Record<string, string>,
  secrets: readonly (string | undefined)[],
  fetchImpl?: FetchLike,
): Promise<{ status: number; ok: boolean; data: OAuthTokenResponse; rawText: string }> {
  const url = `${LOGIN_ORIGIN}/${encodeURIComponent(normalizeTenant(tenant))}/oauth2/v2.0/token`;
  const doFetch = getFetch(fetchImpl);
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await doFetch(url, {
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
      `Microsoft OAuth token request failed: ${safeErrorText((err as Error).message, secrets)}`,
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

async function buildConnectionFromTokenResponse(params: {
  token: OAuthTokenResponse;
  connectionName?: string;
  authType: MsgraphAuthType;
  appId: string;
  tenant: string;
  scopes: readonly string[];
  nowMs: number;
  fetchImpl?: FetchLike;
}): Promise<MsgraphConnection> {
  const accessToken = params.token.access_token?.trim();
  if (!accessToken) {
    throw new ToolError("Microsoft OAuth token response did not include an access_token.");
  }
  const refreshToken = params.token.refresh_token?.trim() ?? "";
  const idClaims = decodeJwtClaims(params.token.id_token);
  const accessClaims = decodeJwtClaims(accessToken);
  const claims = { ...accessClaims, ...idClaims };

  let identityName = String(
    claims.preferred_username ?? claims.upn ?? claims.unique_name ?? claims.email ?? "",
  ).trim();
  let identityId = String(claims.oid ?? claims.sub ?? "").trim();
  const identityTenantId = String(claims.tid ?? "").trim();

  if (!identityName) {
    try {
      const meRes = await getFetch(params.fetchImpl)(
        `${GRAPH_BASE}/me?$select=displayName,mail,userPrincipalName,id`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
          signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        },
      );
      if (meRes.ok) {
        const me = JSON.parse(await meRes.text()) as Record<string, unknown>;
        identityName = strOrEmpty(me.mail) || strOrEmpty(me.userPrincipalName);
        if (!identityId) identityId = strOrEmpty(me.id);
      }
    } catch {
      /* fallback identity fields are best-effort */
    }
  }

  const name = params.connectionName?.trim() || identityName || identityId;
  if (!name) {
    throw new ToolError(
      "Could not determine a connection name from the Microsoft account; pass --connectionName <email>.",
    );
  }
  const expiresIn = finiteNumber(params.token.expires_in, 3600);
  const grantedScopes = normalizeOAuthScopes(
    params.token.scope ? params.token.scope.split(/\s+/).filter(Boolean) : [...params.scopes],
  );

  return {
    name,
    active: true,
    authType: params.authType,
    appId: params.appId,
    tenant: params.tenant,
    identityName,
    identityId: identityId || params.appId,
    identityTenantId,
    scopes: grantedScopes,
    accessToken,
    refreshToken,
    expiresAt: params.nowMs + Math.max(60, expiresIn) * 1000,
    updatedAt: params.nowMs,
  };
}

export async function exchangeAuthorizationCode(params: {
  appId: string;
  tenant: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  scopes?: readonly string[];
  fetchImpl?: FetchLike;
  nowMs?: number;
}): Promise<OAuthTokenResponse> {
  const appId = validateAppId(params.appId);
  const tenant = normalizeTenant(params.tenant);
  const scopes = params.scopes ?? DEFAULT_SCOPES;
  const res = await postTokenEndpoint(
    tenant,
    {
      client_id: appId,
      grant_type: "authorization_code",
      code: params.code,
      redirect_uri: params.redirectUri,
      code_verifier: params.codeVerifier,
      scope: scopes.join(" "),
    },
    [params.code, params.codeVerifier],
    params.fetchImpl,
  );
  if (!res.ok || res.data.error || !res.data.access_token) {
    const code = res.data.error ? `${res.data.error}: ` : "";
    const detail = res.data.error_description || res.rawText.slice(0, 300) || `HTTP ${res.status}`;
    throw new ToolError(
      `Microsoft OAuth code exchange failed (${code}${safeErrorText(detail, [params.code, params.codeVerifier])})`,
    );
  }
  return res.data;
}

export async function requestDeviceCode(params: {
  appId: string;
  tenant: string;
  scopes?: readonly string[];
  fetchImpl?: FetchLike;
}): Promise<{
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresInSec: number;
  intervalSec: number;
}> {
  const appId = validateAppId(params.appId);
  const tenant = normalizeTenant(params.tenant);
  const scopes = params.scopes ?? DEFAULT_SCOPES;
  const url = `${LOGIN_ORIGIN}/${encodeURIComponent(tenant)}/oauth2/v2.0/devicecode`;
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await getFetch(params.fetchImpl)(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        client_id: appId,
        scope: scopes.join(" "),
      }).toString(),
      signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ToolError(
      `Microsoft device-code request failed: ${safeErrorText((err as Error).message)}`,
    );
  }
  const rawText = await res.text();
  let data: DeviceCodeResponse = {};
  if (rawText.trim()) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (isRecord(parsed)) data = parsed as DeviceCodeResponse;
    } catch {
      /* handled below */
    }
  }
  const verificationUri = data.verification_uri || data.verification_url || "";
  if (!res.ok || data.error || !data.device_code || !data.user_code || !verificationUri) {
    const detail = data.error_description || data.error || rawText.slice(0, 300) || `${res.status}`;
    throw new ToolError(`Device-code login failed: ${safeErrorText(detail)}`);
  }
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUri,
    expiresInSec: finiteNumber(data.expires_in, 900),
    intervalSec: Math.max(1, finiteNumber(data.interval, 5)),
  };
}

export async function pollDeviceCodeToken(params: {
  appId: string;
  tenant: string;
  deviceCode: string;
  intervalSec: number;
  expiresInSec: number;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  nowMs?: () => number;
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<OAuthTokenResponse> {
  const nowMs = params.nowMs ?? (() => Date.now());
  const sleep = params.sleepImpl ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const maxMs = Math.min(params.timeoutMs ?? 300_000, params.expiresInSec * 1000);
  const deadline = nowMs() + maxMs;
  let intervalMs = Math.max(1000, params.intervalSec * 1000);

  while (nowMs() < deadline) {
    const remaining = deadline - nowMs();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
    if (nowMs() >= deadline) break;

    const res = await postTokenEndpoint(
      params.tenant,
      {
        client_id: validateAppId(params.appId),
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: params.deviceCode,
      },
      [params.deviceCode],
      params.fetchImpl,
    );
    if (res.ok && res.data.access_token) {
      return res.data;
    }
    const err = res.data.error;
    if (err === "authorization_pending") {
      continue;
    }
    if (err === "slow_down") {
      intervalMs += 5000;
      continue;
    }
    const detail = res.data.error_description || err || res.rawText.slice(0, 300);
    throw new ToolError(`Device-code login failed: ${safeErrorText(detail, [params.deviceCode])}`);
  }

  throw new ToolError(
    `Timed out after ${Math.round(maxMs / 1000)}s waiting for device-code login.`,
  );
}

export async function loginWithPkce(options: {
  connectionName?: string;
  appId: string;
  tenant?: string;
  scopes?: readonly string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  onAuthorizeUrl: (url: string) => void | Promise<void>;
}): Promise<MsgraphConnectionSummary> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const appId = validateAppId(options.appId);
  const tenant = normalizeTenant(options.tenant);
  const scopes = options.scopes ?? DEFAULT_SCOPES;
  const pkce = createPkceChallenge();
  const server = await startPkceCallbackServer({
    expectedState: pkce.state,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });

  try {
    const authUrl = buildAuthorizeUrl({
      appId,
      tenant,
      redirectUri: server.redirectUri,
      codeChallenge: pkce.codeChallenge,
      state: pkce.state,
      scopes,
    });
    await options.onAuthorizeUrl(authUrl);
    const code = await server.waitForCode();
    const token = await exchangeAuthorizationCode({
      appId,
      tenant,
      code,
      redirectUri: server.redirectUri,
      codeVerifier: pkce.codeVerifier,
      scopes,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    const conn = await buildConnectionFromTokenResponse({
      token,
      ...(options.connectionName ? { connectionName: options.connectionName } : {}),
      authType: "browser",
      appId,
      tenant,
      scopes,
      nowMs: nowMs(),
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    upsertConnection(conn, env);
    return summarizeConnection(conn, nowMs());
  } finally {
    await server.close();
  }
}

export async function loginWithDeviceCode(options: {
  connectionName?: string;
  appId: string;
  tenant?: string;
  scopes?: readonly string[];
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  sleepImpl?: (ms: number) => Promise<void>;
  onDeviceCode: (info: { verificationUri: string; userCode: string }) => void | Promise<void>;
}): Promise<MsgraphConnectionSummary> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const appId = validateAppId(options.appId);
  const tenant = normalizeTenant(options.tenant);
  const scopes = options.scopes ?? DEFAULT_SCOPES;

  const dc = await requestDeviceCode({
    appId,
    tenant,
    scopes,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  await options.onDeviceCode({ verificationUri: dc.verificationUri, userCode: dc.userCode });

  const token = await pollDeviceCodeToken({
    appId,
    tenant,
    deviceCode: dc.deviceCode,
    intervalSec: dc.intervalSec,
    expiresInSec: dc.expiresInSec,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    nowMs,
    ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
  });
  const conn = await buildConnectionFromTokenResponse({
    token,
    ...(options.connectionName ? { connectionName: options.connectionName } : {}),
    authType: "deviceCode",
    appId,
    tenant,
    scopes,
    nowMs: nowMs(),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  upsertConnection(conn, env);
  return summarizeConnection(conn, nowMs());
}

function reLoginHint(connName: string): string {
  return `Run \`ops msgraph login --connectionName ${connName}\` (or see the msgraph-setup skill) to sign in again.`;
}

function isTokenUsable(conn: MsgraphConnection, nowMs: number): boolean {
  return Boolean(conn.accessToken) && conn.expiresAt - nowMs > TOKEN_EXPIRY_BUFFER_MS;
}

export async function refreshConnectionToken(
  connectionName: string,
  options: {
    force?: boolean;
    env?: NodeJS.ProcessEnv;
    nowMs?: () => number;
    fetchImpl?: FetchLike;
  } = {},
): Promise<MsgraphConnection> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const storePath = msgraphStorePath(env);
  const key = `${storePath}::${connectionName}`;

  const existing = refreshInFlight.get(key);
  if (existing) {
    return existing;
  }

  const run = (async (): Promise<MsgraphConnection> => {
    // Re-read from disk before calling /token so another process's rotation is never overwritten or revoked.
    const latestStore = readConnectionsStore(env);
    const current = latestStore.connections.find((c) => c.name === connectionName);
    if (!current) {
      throw new ToolError(
        `Microsoft Graph connection "${connectionName}" is no longer present. ${reLoginHint(connectionName)}`,
      );
    }

    const tNow = nowMs();
    if (!options.force && isTokenUsable(current, tNow)) {
      return current;
    }

    if (!current.refreshToken) {
      throw new ToolError(
        `Microsoft Graph session for "${current.name}" expired and has no refresh token. ${reLoginHint(current.name)}`,
      );
    }

    const usedRefreshToken = current.refreshToken;
    const scopes = normalizeOAuthScopes(
      current.scopes.length > 0 ? current.scopes : [...DEFAULT_SCOPES],
    );
    const tokenRes = await postTokenEndpoint(
      current.tenant,
      {
        client_id: current.appId,
        grant_type: "refresh_token",
        refresh_token: usedRefreshToken,
        scope: scopes.join(" "),
      },
      [current.accessToken, usedRefreshToken],
      options.fetchImpl,
    );

    if (!tokenRes.ok || tokenRes.data.error || !tokenRes.data.access_token) {
      // Another process may have rotated the token while our request was in flight.
      const diskAfterError = readConnectionsStore(env).connections.find(
        (c) => c.name === connectionName,
      );
      if (
        diskAfterError &&
        diskAfterError.refreshToken !== usedRefreshToken &&
        isTokenUsable(diskAfterError, nowMs())
      ) {
        return diskAfterError;
      }

      const errCode = tokenRes.data.error || `HTTP ${tokenRes.status}`;
      const detail = tokenRes.data.error_description
        ? `: ${safeErrorText(tokenRes.data.error_description.split("\r\n")[0] ?? "", [current.accessToken, usedRefreshToken])}`
        : "";
      throw new ToolError(
        `Microsoft Graph session for "${current.name}" expired or was revoked (${errCode}${detail}). ${reLoginHint(current.name)}`,
      );
    }

    const updatedAt = nowMs();
    const expiresInSec = finiteNumber(tokenRes.data.expires_in, 3600);
    const rotatedRefresh = tokenRes.data.refresh_token?.trim() || usedRefreshToken;
    const grantedScopes = normalizeOAuthScopes(
      tokenRes.data.scope ? tokenRes.data.scope.split(/\s+/).filter(Boolean) : scopes,
    );

    // Re-read before writing so concurrent connection switches/adds are preserved.
    const freshStore = readConnectionsStore(env);
    let updatedConn: MsgraphConnection | undefined;
    const nextConnections = freshStore.connections.map((c) => {
      if (c.name !== connectionName) return c;
      updatedConn = {
        ...c,
        accessToken: tokenRes.data.access_token ?? c.accessToken,
        refreshToken: rotatedRefresh,
        scopes: grantedScopes,
        expiresAt: updatedAt + Math.max(60, expiresInSec) * 1000,
        updatedAt,
      };
      return updatedConn;
    });

    if (!updatedConn) {
      throw new ToolError(
        `Microsoft Graph connection "${connectionName}" disappeared during refresh. ${reLoginHint(connectionName)}`,
      );
    }

    writeConnectionsStore({ ...freshStore, connections: nextConnections }, env);
    return updatedConn;
  })().finally(() => {
    refreshInFlight.delete(key);
  });

  refreshInFlight.set(key, run);
  return run;
}

export async function ensureValidAccessToken(
  ctx?: Pick<ToolContext, "tier" | "cfg" | "provider">,
  options: GraphCallOptions & { forceRefresh?: boolean } = {},
): Promise<MsgraphConnection> {
  const env = options.env ?? process.env;
  const nowMs = options.nowMs ?? (() => Date.now());
  const store = readConnectionsStore(env);
  const conn = selectActiveConnection(store, ctx?.provider.account);
  if (!options.forceRefresh && isTokenUsable(conn, nowMs())) {
    return conn;
  }
  return refreshConnectionToken(conn.name, {
    force: Boolean(options.forceRefresh),
    env,
    nowMs,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
}

export function buildGraphUrl(path: string, query: GraphQuery = {}): string {
  if (!path.startsWith("/") || path.includes("..") || path.includes("://")) {
    throw new ToolError(`Refusing invalid Microsoft Graph path: ${path}`);
  }
  const qs = Object.entries(query)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join("&");
  const candidate = `${GRAPH_BASE}${path}${qs ? `?${qs}` : ""}`;
  const parsed = new URL(candidate);
  if (parsed.origin !== GRAPH_ORIGIN || !parsed.pathname.startsWith("/v1.0/")) {
    throw new ToolError(`Refusing off-origin Microsoft Graph URL: ${parsed.origin}`);
  }
  return candidate;
}

function parseGraphError(rawText: string, statusText: string, secrets: string[]): string {
  if (!rawText.trim()) return statusText || "request failed";
  try {
    const parsed: unknown = JSON.parse(rawText);
    if (isRecord(parsed) && isRecord(parsed.error)) {
      const code = strOrEmpty(parsed.error.code);
      const msg = strOrEmpty(parsed.error.message);
      const combined = code && msg ? `${code}: ${msg}` : msg || code;
      if (combined) return safeErrorText(combined, secrets);
    }
  } catch {
    /* non-JSON error body */
  }
  return safeErrorText(rawText.slice(0, 400), secrets);
}

export async function graph<T = JsonObject>(
  req: GraphRequest,
  ctx?: Pick<ToolContext, "tier" | "cfg" | "provider">,
  options: GraphCallOptions = {},
): Promise<T> {
  const url = buildGraphUrl(req.path, req.query);
  const method = (req.method ?? "get").toUpperCase();
  const timeoutMs = options.timeoutMs ?? ctx?.cfg.execution.timeoutMs ?? GRAPH_TIMEOUT_MS;
  const doFetch = getFetch(options.fetchImpl);

  const attempt = async (forceRefresh: boolean): Promise<T> => {
    const conn = await ensureValidAccessToken(ctx, { ...options, forceRefresh });
    const secrets = [conn.accessToken, conn.refreshToken];
    const headers: Record<string, string> = {
      Authorization: `Bearer ${conn.accessToken}`,
      Accept: "application/json",
      ...req.headers,
    };
    if (req.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await doFetch(url, {
        method,
        headers,
        signal: AbortSignal.timeout(timeoutMs),
        ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
      });
    } catch (err) {
      throw new ToolError(
        `Microsoft Graph request failed: ${safeErrorText((err as Error).message, secrets)}`,
      );
    }

    if (res.status === 401 && !forceRefresh) {
      await res.text().catch(() => "");
      return attempt(true);
    }

    if (res.status === 204) {
      return undefined as T;
    }

    const text = await res.text();
    if (!res.ok) {
      const detail = parseGraphError(text, res.statusText ?? "", secrets);
      if (res.status === 401) {
        throw new ToolError(
          `Microsoft Graph returned 401 Unauthorized for "${conn.name}" (${detail}). ${reLoginHint(conn.name)}`,
        );
      }
      if (res.status === 403) {
        throw new ToolError(
          `Microsoft Graph returned 403 Forbidden (${detail}). Verify the Entra app has the required Graph permissions and consent (see msgraph-setup).`,
        );
      }
      if (res.status === 429) {
        const retryAfter = res.headers?.get?.("retry-after")?.trim();
        const suffix = retryAfter ? ` Retry after ${retryAfter}s.` : "";
        throw new ToolError(`Microsoft Graph rate limited (429): ${detail}.${suffix}`);
      }
      throw new ToolError(`Microsoft Graph API ${res.status}: ${detail}`);
    }

    if (!text.trim()) {
      return undefined as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ToolError("Microsoft Graph API returned non-JSON response.");
    }
  };

  return attempt(false);
}

export async function whoami(
  ctx?: Pick<ToolContext, "tier" | "cfg" | "provider">,
  options: GraphCallOptions = {},
): Promise<{
  connection: {
    connectionName: string;
    connectedAs: string;
    authType: MsgraphAuthType;
    appId: string;
    appTenant: string;
  };
  user: Partial<Record<"displayName" | "mail" | "userPrincipalName", unknown>>;
}> {
  const conn = await ensureValidAccessToken(ctx, options);
  const me = await graph<JsonObject>(
    {
      path: "/me",
      query: { $select: "displayName,mail,userPrincipalName" },
    },
    ctx,
    options,
  );
  return {
    connection: {
      connectionName: conn.name,
      connectedAs: conn.identityName,
      authType: conn.authType,
      appId: conn.appId,
      appTenant: conn.tenant,
    },
    user: pick(me, ["displayName", "mail", "userPrincipalName"]),
  };
}

/** Opaque upload-session URLs must stay on Microsoft Outlook hosts (no caller-supplied URL). */
export function assertAttachmentUploadUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError("Graph returned an invalid attachment upload URL");
  }
  if (url.protocol !== "https:") {
    throw new ToolError("attachment upload URL must be https");
  }
  const host = url.hostname.toLowerCase();
  const allowed =
    host === "outlook.office.com" ||
    host === "outlook.office365.com" ||
    host.endsWith(".outlook.office.com") ||
    host.endsWith(".outlook.office365.com");
  if (!allowed) {
    throw new ToolError(`attachment upload host not allowed: ${host}`);
  }
  return url.toString();
}

/** Sequential byte-range PUTs to a Graph attachment upload session (pre-authenticated URL). */
export async function putAttachmentChunks(
  uploadUrl: string,
  filePath: string,
  size: number,
  fetchImpl?: FetchLike,
): Promise<void> {
  const url = assertAttachmentUploadUrl(uploadUrl);
  const doFetch = getFetch(fetchImpl);
  const fd = openSync(filePath, "r");
  try {
    let offset = 0;
    while (offset < size) {
      const end = Math.min(offset + ATTACHMENT_CHUNK_BYTES, size) - 1;
      const length = end - offset + 1;
      const buf = Buffer.alloc(length);
      const n = readSync(fd, buf, 0, length, offset);
      if (n !== length) {
        throw new ToolError(`short read while attaching ${basename(filePath)}`);
      }
      const res = await doFetch(url, {
        method: "PUT",
        headers: {
          "Content-Length": String(length),
          "Content-Range": `bytes ${offset}-${end}/${size}`,
          "Content-Type": "application/octet-stream",
        },
        body: buf,
        signal: AbortSignal.timeout(ATTACHMENT_UPLOAD_TIMEOUT_MS),
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new ToolError(
          `attachment upload failed (${res.status})${detail ? `: ${safeErrorText(detail.slice(0, 200))}` : ""}`,
        );
      }
      offset = end + 1;
    }
  } finally {
    closeSync(fd);
  }
}

export function simpleFileAttachment(file: AttachmentUploadFile): JsonObject {
  if (file.size > ATTACHMENT_SIMPLE_MAX_BYTES) {
    throw new ToolError(
      `${file.name} is larger than ${ATTACHMENT_SIMPLE_MAX_BYTES} bytes and needs an upload session`,
    );
  }
  const contentId =
    file.contentId !== undefined ? validateContentId(file.contentId, "contentId") : undefined;
  const isInline = file.isInline ?? (contentId !== undefined ? true : undefined);
  const attachment: JsonObject = {
    "@odata.type": "#microsoft.graph.fileAttachment",
    name: file.name,
    contentBytes: readFileSync(file.path).toString("base64"),
  };
  if (file.contentType) attachment.contentType = file.contentType;
  if (isInline !== undefined) attachment.isInline = isInline;
  if (contentId !== undefined) attachment.contentId = contentId;
  return attachment;
}

export async function attachFilesToMessage(
  messageId: string,
  files: AttachmentUploadFile[],
  ctx?: Pick<ToolContext, "tier" | "cfg" | "provider">,
  options: GraphCallOptions = {},
): Promise<void> {
  const encodedId = encodeURIComponent(messageId);
  await Promise.all(
    files.map(async (file) => {
      if (file.size <= ATTACHMENT_SIMPLE_MAX_BYTES) {
        await graph(
          {
            method: "post",
            path: `/me/messages/${encodedId}/attachments`,
            body: simpleFileAttachment(file),
          },
          ctx,
          options,
        );
        return;
      }
      const contentId =
        file.contentId !== undefined ? validateContentId(file.contentId, "contentId") : undefined;
      const isInline = file.isInline ?? (contentId !== undefined ? true : undefined);
      const item: JsonObject = {
        attachmentType: "file",
        name: file.name,
        size: file.size,
      };
      if (file.contentType) item.contentType = file.contentType;
      if (isInline !== undefined) item.isInline = isInline;
      if (contentId !== undefined) item.contentId = contentId;
      const session = await graph<{ uploadUrl?: string }>(
        {
          method: "post",
          path: `/me/messages/${encodedId}/attachments/createUploadSession`,
          body: { AttachmentItem: item },
        },
        ctx,
        options,
      );
      if (typeof session.uploadUrl !== "string" || !session.uploadUrl) {
        throw new ToolError(`Graph did not return an upload URL for ${file.name}`);
      }
      await putAttachmentChunks(session.uploadUrl, file.path, file.size, options.fetchImpl);
    }),
  );
}
