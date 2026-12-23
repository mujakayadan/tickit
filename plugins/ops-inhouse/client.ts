import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";
import { opsHome } from "./lib/core/config.ts";
import { checkPath, isWithinRoot } from "./lib/core/paths.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";

const DEFAULT_API = "https://api.inhouse.ai";
const TIMEOUT_MS = 60_000;
const REPLY_TIMEOUT_MS = 45_000;
const TRIGGER_CONFIRM_TIMEOUT_MS = 8_000;
const CREATE_THREAD_TIMEOUT_MS = 30_000;
const ATTACHMENT_POLL_INTERVAL_MS = 1_000;
const ATTACHMENT_POLL_TIMEOUT_MS = 20_000;
const WAIT_MIN_SECONDS = 5;
const WAIT_MAX_SECONDS = 50;
const WAIT_DEFAULT_SECONDS = 35;
const WAIT_POLL_INTERVAL_MS = 2_500;
const WAIT_STALL_POLL_THRESHOLD = 3;
const UPLOAD_MAX_BYTES = 25 * 1024 * 1024;
const REPLY_MAX_CHARS = 16_000;
const STORAGE_ID_MAX = 20;
const DEFAULT_PAGE_LIMIT = 45_000;
const MAX_PAGE_LIMIT = 50_000;
const MAX_FALLBACK_METADATA_CHARS = 1_000;
const SCAN_MAX_ITEMS = 50;
const SCAN_MAX_PLACEHOLDER_SNIPPETS = 3;
const SCAN_SNIPPET_MAX_CHARS = 200;
const MIME_BY_EXTENSION: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};
const TEXT_FIELDS = ["text", "content", "markdown", "body"] as const;
const PAGINATION_KEYS = new Set([
  "offset",
  "limit",
  "totalChars",
  "returnedChars",
  "hasMore",
  "nextOffset",
]);
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9._-]{1,64}$/;
const JWT_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;
const MAX_DATE_MS = 8.64e15;

export type InhouseTokenSource = "env" | "file" | "none";

export interface InhouseTokenMetadata {
  /** True when the token is a 3-segment base64url JWT with JSON header/payload and valid numeric claims. */
  valid: boolean;
  /** True when `exp` is present and at or before the current time. */
  expired: boolean;
  /** ISO-8601 UTC timestamp for `exp`, or null when absent/invalid. */
  expiresAt: string | null;
  /** Whole seconds remaining until `exp` (negative when expired), or null when `exp` is absent/invalid. */
  expiresInSeconds: number | null;
  /** Numeric `exp` claim (Unix seconds), or null. */
  exp: number | null;
  /** Numeric `iat` claim (Unix seconds), or null. */
  iat: number | null;
  /** Non-empty string `sub` claim, or null. */
  sub: string | null;
  /** Validation failure reason when `valid` is false, else null. */
  reason: string | null;
}

export interface InhouseTokenResolution {
  /** True when a valid, non-expired token is available. */
  ready: boolean;
  /** Selected token source (`env`, `file`, or `none`). */
  source: InhouseTokenSource;
  /** True when `INHOUSE_ACCESS_TOKEN` was present but ignored in favor of a valid/newer token file. */
  staleEnvIgnored: boolean;
  /** True when the selected token is expired. */
  expired: boolean;
  /** True when a token was present in the selected source but failed JWT validation. */
  malformed: boolean;
  /** ISO-8601 UTC timestamp for `exp`, or null. */
  expiresAt: string | null;
  /** Whole seconds remaining until `exp`, or null. */
  expiresInSeconds: number | null;
  /** Numeric `exp` claim (Unix seconds), or null. */
  exp: number | null;
  /** Numeric `iat` claim (Unix seconds), or null. */
  iat: number | null;
  /** Non-empty string `sub` claim, or null. */
  sub: string | null;
  /** Validation failure reason when `malformed` is true, else null. */
  reason: string | null;
  /** Path checked for the live token file. */
  tokenPath: string;
}

export interface InhouseStatus {
  ready: boolean;
  host: string | null;
  source: InhouseTokenSource;
  expired: boolean;
  expiresAt: string | null;
  expiresInSeconds: number | null;
  staleEnvIgnored: boolean;
}

interface Endpoint {
  base: string;
  token: string;
  host: string;
  source: Exclude<InhouseTokenSource, "none">;
}

function resolveOpsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPS_HOME?.trim() || opsHome();
}

/** Path to the live Inhouse token file (`~/.ops/inhouse.token`, honoring `OPS_HOME`). */
export function inhouseTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOpsHome(env), "inhouse.token");
}

function stripBearer(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.toLowerCase().startsWith("bearer ") ? trimmed.slice(7).trim() : trimmed;
}

function decodeBase64UrlJson(segment: string): Record<string, unknown> | null {
  // Base64url lengths of 4n+1 cannot represent whole bytes.
  if (!JWT_SEGMENT_RE.test(segment) || segment.length % 4 === 1) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return isRecord(parsed) && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function invalidMetadata(reason: string): InhouseTokenMetadata {
  return {
    valid: false,
    expired: false,
    expiresAt: null,
    expiresInSeconds: null,
    exp: null,
    iat: null,
    sub: null,
    reason,
  };
}

/**
 * Decode and validate an Inhouse JWT payload locally (`exp`/`iat`/`sub` metadata only).
 * Never logs or returns the raw token string.
 */
export function inspectInhouseToken(rawToken: string, nowMs = Date.now()): InhouseTokenMetadata {
  const token = stripBearer(rawToken);
  if (!token) return invalidMetadata("token is empty");

  const parts = token.split(".");
  if (parts.length !== 3) {
    return invalidMetadata("token must have 3 base64url JWT segments");
  }
  const [headerSeg, payloadSeg, sigSeg] = parts;
  if (!headerSeg || !payloadSeg || !sigSeg || !JWT_SEGMENT_RE.test(sigSeg)) {
    return invalidMetadata("token must have 3 valid base64url JWT segments");
  }

  const header = decodeBase64UrlJson(headerSeg);
  if (!header) return invalidMetadata("JWT header is not valid base64url JSON");
  const payload = decodeBase64UrlJson(payloadSeg);
  if (!payload) return invalidMetadata("JWT payload is not valid base64url JSON");

  let exp: number | null = null;
  if (payload.exp !== undefined) {
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
      return invalidMetadata("JWT exp claim must be a finite number");
    }
    const ms = payload.exp * 1000;
    if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) {
      return invalidMetadata("JWT exp claim is out of valid date range");
    }
    exp = payload.exp;
  }

  let iat: number | null = null;
  if (payload.iat !== undefined) {
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
      return invalidMetadata("JWT iat claim must be a finite number");
    }
    iat = payload.iat;
  }

  const sub = optionalString(payload.sub);
  if (exp === null) {
    return {
      valid: true,
      expired: false,
      expiresAt: null,
      expiresInSeconds: null,
      exp: null,
      iat,
      sub,
      reason: null,
    };
  }

  const nowSeconds = Math.floor(nowMs / 1000);
  const expiresInSeconds = Math.floor(exp - nowSeconds);
  const expired = exp <= nowSeconds;
  return {
    valid: true,
    expired,
    expiresAt: new Date(exp * 1000).toISOString(),
    expiresInSeconds,
    exp,
    iat,
    sub,
    reason: null,
  };
}

function readTokenFile(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

function isUsableToken(meta: InhouseTokenMetadata | null): boolean {
  return Boolean(meta?.valid && !meta.expired);
}

function isFileNewer(fileMeta: InhouseTokenMetadata, envMeta: InhouseTokenMetadata): boolean {
  if (fileMeta.iat !== null && envMeta.iat !== null && fileMeta.iat !== envMeta.iat) {
    return fileMeta.iat > envMeta.iat;
  }
  if (fileMeta.exp !== null && envMeta.exp !== null && fileMeta.exp !== envMeta.exp) {
    return fileMeta.exp > envMeta.exp;
  }
  return false;
}

interface InternalTokenResolution {
  token: string | null;
  resolution: InhouseTokenResolution;
}

function buildResolution(
  source: InhouseTokenSource,
  meta: InhouseTokenMetadata | null,
  staleEnvIgnored: boolean,
  tokenPath: string,
): InhouseTokenResolution {
  if (!meta || source === "none") {
    return {
      ready: false,
      source: "none",
      staleEnvIgnored: false,
      expired: false,
      malformed: false,
      expiresAt: null,
      expiresInSeconds: null,
      exp: null,
      iat: null,
      sub: null,
      reason: null,
      tokenPath,
    };
  }
  return {
    ready: meta.valid && !meta.expired,
    source,
    staleEnvIgnored,
    expired: meta.expired,
    malformed: !meta.valid,
    expiresAt: meta.expiresAt,
    expiresInSeconds: meta.expiresInSeconds,
    exp: meta.exp,
    iat: meta.iat,
    sub: meta.sub,
    reason: meta.reason,
    tokenPath,
  };
}

function resolveAuth(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): InternalTokenResolution {
  const tokenPath = inhouseTokenPath(env);
  const envClean = stripBearer(env.INHOUSE_ACCESS_TOKEN ?? "");
  const fileClean = stripBearer(readTokenFile(tokenPath));
  const envMeta = envClean ? inspectInhouseToken(envClean, nowMs) : null;
  const fileMeta = fileClean ? inspectInhouseToken(fileClean, nowMs) : null;

  if (!envMeta && !fileMeta) {
    return { token: null, resolution: buildResolution("none", null, false, tokenPath) };
  }

  // Prefer a valid file over an expired/malformed or older env token so live logins work without restart.
  if (
    fileMeta &&
    isUsableToken(fileMeta) &&
    (!isUsableToken(envMeta) || (envMeta !== null && isFileNewer(fileMeta, envMeta)))
  ) {
    return {
      token: fileClean,
      resolution: buildResolution("file", fileMeta, Boolean(envClean), tokenPath),
    };
  }

  if (isUsableToken(envMeta)) {
    return {
      token: envClean,
      resolution: buildResolution("env", envMeta, false, tokenPath),
    };
  }

  if (envMeta && fileMeta) {
    if ((!envMeta.valid && fileMeta.valid) || isFileNewer(fileMeta, envMeta)) {
      return {
        token: null,
        resolution: buildResolution("file", fileMeta, false, tokenPath),
      };
    }
    return {
      token: null,
      resolution: buildResolution("env", envMeta, false, tokenPath),
    };
  }

  if (fileMeta) {
    return { token: null, resolution: buildResolution("file", fileMeta, false, tokenPath) };
  }
  return { token: null, resolution: buildResolution("env", envMeta, false, tokenPath) };
}

/**
 * Resolve the active Inhouse token source and JWT metadata per call without returning the raw token.
 */
export function resolveInhouseToken(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): InhouseTokenResolution {
  return resolveAuth(env, nowMs).resolution;
}

function parseApiUrl(env: NodeJS.ProcessEnv): URL {
  const raw = env.INHOUSE_API_URL?.trim() || DEFAULT_API;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError("INHOUSE_API_URL must be an absolute URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new ToolError("INHOUSE_API_URL must be https, or http on localhost");
  }
  return url;
}

function authRemediation(source: InhouseTokenSource): string {
  const staleHint =
    source === "env" || source === "file"
      ? " If INHOUSE_ACCESS_TOKEN is set in a parent process environment, `ops inhouse login` writes a newer ~/.ops/inhouse.token that overrides stale env tokens automatically (or unset INHOUSE_ACCESS_TOKEN)."
      : "";
  return `Run \`ops inhouse login\` in your terminal to save a fresh token to ~/.ops/inhouse.token (takes effect immediately, no restart needed).${staleHint} Never paste the token into chat.`;
}

function requireEndpoint(env: NodeJS.ProcessEnv = process.env): Endpoint {
  const url = parseApiUrl(env);
  const { token, resolution } = resolveAuth(env);
  if (resolution.source === "none") {
    throw new ToolError(`Inhouse is not signed in. ${authRemediation("none")}`);
  }
  const sourceLabel = resolution.source === "env" ? "INHOUSE_ACCESS_TOKEN" : "~/.ops/inhouse.token";
  if (resolution.expired) {
    const at = resolution.expiresAt ? ` at ${resolution.expiresAt}` : "";
    throw new ToolError(
      `Inhouse token from ${sourceLabel} expired${at}. ${authRemediation(resolution.source)}`,
    );
  }
  if (resolution.malformed || !token) {
    const why = resolution.reason ? ` (${resolution.reason})` : "";
    throw new ToolError(
      `Inhouse token from ${sourceLabel} is malformed${why}. ${authRemediation(resolution.source)}`,
    );
  }
  return {
    base: url.origin.replace(/\/$/, ""),
    token,
    host: url.host,
    source: resolution.source,
  };
}

export function inhouseStatus(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): InhouseStatus {
  const res = resolveInhouseToken(env, nowMs);
  let host: string | null = null;
  let validUrl = true;
  if (res.source !== "none") {
    try {
      host = parseApiUrl(env).host;
    } catch {
      validUrl = false;
    }
  }
  return {
    ready: validUrl && res.ready,
    host,
    source: res.source,
    expired: res.expired,
    expiresAt: res.expiresAt,
    expiresInSeconds: res.expiresInSeconds,
    staleEnvIgnored: res.staleEnvIgnored,
  };
}

async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const ep = requireEndpoint(env);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${ep.token}`,
    Accept: "application/json",
  };
  const init: RequestInit = {
    method,
    headers,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${ep.base}${path}`, init).catch((err: Error) => {
    throw new ToolError(`${ep.host} unreachable: ${err.message}`);
  });
  const text = await res.text();
  let data: unknown = text;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text.slice(0, 500);
    }
  }
  if (!res.ok) {
    const detail =
      typeof data === "object" && data && "message" in data
        ? String((data as { message: unknown }).message)
        : typeof data === "string"
          ? data
          : text.slice(0, 200);
    const baseMsg = `${ep.host} ${method} ${path} returned ${res.status}${detail ? `: ${detail}` : ""}`;
    if (res.status === 401 || res.status === 403) {
      throw new ToolError(`${baseMsg}. ${authRemediation(ep.source)}`);
    }
    throw new ToolError(baseMsg);
  }
  return data as T;
}

export interface InhouseProfile {
  userId: string | null;
  firstName: string | null;
  lastName: string | null;
  subscriptionStatus: string | null;
  subscriptionType: string | null;
  threadsRemainingAsk: number | null;
  threadsRemainingDraft: number | null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function requireSafeId(value: string, field: string): string {
  const trimmed = value.trim();
  if (!SAFE_ID_RE.test(trimmed)) {
    throw new ToolError(`${field} has an invalid format`);
  }
  return trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function authErrorSuffix(
  detail: string,
  source: Endpoint["source"],
  statusCode?: number | null,
): string {
  return statusCode === 401 ||
    statusCode === 403 ||
    /unauthori|forbidden|401|403|expired|invalid token/i.test(detail)
    ? `. ${authRemediation(source)}`
    : "";
}

/** Account summary from GET /api/user/get-metadata. */
export async function getMetadata(env?: NodeJS.ProcessEnv): Promise<InhouseProfile> {
  const raw = await api<Record<string, unknown>>("GET", "/api/user/get-metadata", undefined, env);
  return {
    userId: optionalString(raw.user_id),
    firstName: optionalString(raw.first_name),
    lastName: optionalString(raw.last_name),
    subscriptionStatus: optionalString(raw.subscription_status),
    subscriptionType: optionalString(raw.subscription_type),
    threadsRemainingAsk: optionalNumber(raw.threads_remaining_ask),
    threadsRemainingDraft: optionalNumber(raw.threads_remaining_draft),
  };
}

export function listThreads(env?: NodeJS.ProcessEnv) {
  return api<unknown>("GET", "/api/user/list-threads", undefined, env);
}

export function documentLibrary(env?: NodeJS.ProcessEnv) {
  return api<unknown>("GET", "/api/user/document-library", undefined, env);
}

export interface PaginationOptions {
  offset?: number | undefined;
  limit?: number | undefined;
}

export interface PaginatedSlice {
  offset: number;
  limit: number;
  totalChars: number;
  returnedChars: number;
  hasMore: boolean;
  nextOffset: number | null;
  text: string;
  [key: string]: unknown;
}

export interface SaveDocumentResult {
  saved: true;
  path: string;
  bytes: number;
  chars: number;
  version?: number | string;
}

export interface DocumentScanSnippet {
  line: number;
  text: string;
}

export interface DocumentScanPlaceholder {
  placeholder: string;
  count: number;
  snippets: DocumentScanSnippet[];
}

export interface DocumentScanTodo {
  marker: "TODO" | "FIXME" | "XXX";
  line: number;
  snippet: string;
}

export interface DocumentScanDraftingSection {
  heading: string;
  line: number;
  items: DocumentScanSnippet[];
}

export interface DocumentScanResult {
  threadId: string;
  docId: string;
  version?: number | string;
  title?: string;
  totalChars: number;
  placeholderCount: number;
  todoCount: number;
  draftingNoteCount: number;
  hasUnresolvedItems: boolean;
  truncatedScanItems: number;
  placeholders: DocumentScanPlaceholder[];
  todos: DocumentScanTodo[];
  draftingNotes: DocumentScanDraftingSection[];
}

function validatePagination(options?: PaginationOptions): void {
  if (!options) return;
  if (options.offset !== undefined && (!Number.isInteger(options.offset) || options.offset < 0)) {
    throw new ToolError("offset must be a non-negative integer");
  }
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > MAX_PAGE_LIMIT)
  ) {
    throw new ToolError(`limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`);
  }
}

function extractTextPayload(data: unknown): {
  text: string;
  metadata: Record<string, unknown>;
} {
  if (typeof data === "string") {
    return { text: data, metadata: {} };
  }
  if (isRecord(data) && !Array.isArray(data)) {
    for (const key of TEXT_FIELDS) {
      const value = data[key];
      if (typeof value === "string") {
        const metadata: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(data)) {
          if ((TEXT_FIELDS as readonly string[]).includes(k) || PAGINATION_KEYS.has(k)) continue;
          if (v !== undefined) metadata[k] = v;
        }
        return { text: value, metadata };
      }
    }
    const metadata: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(data)) {
      if (PAGINATION_KEYS.has(k)) continue;
      if (
        typeof v === "number" ||
        typeof v === "boolean" ||
        (typeof v === "string" && v.length <= MAX_FALLBACK_METADATA_CHARS)
      ) {
        metadata[k] = v;
      }
    }
    return {
      text: JSON.stringify(data, null, 2) ?? "",
      metadata,
    };
  }
  return {
    text: JSON.stringify(data, null, 2) ?? String(data ?? ""),
    metadata: {},
  };
}

/**
 * Return `data` unchanged when unpaginated and within the 45k-char ceiling; otherwise
 * return a character-range slice `{ offset, limit, totalChars, returnedChars, hasMore, nextOffset, text }`
 * while preserving non-text top-level metadata when present.
 */
export function paginatePayload(data: unknown, options?: PaginationOptions): unknown {
  validatePagination(options);
  const { text: fullText, metadata } = extractTextPayload(data);
  if (
    options?.offset === undefined &&
    options?.limit === undefined &&
    fullText.length <= DEFAULT_PAGE_LIMIT
  ) {
    return data;
  }
  const offset = options?.offset ?? 0;
  const limit = options?.limit ?? DEFAULT_PAGE_LIMIT;
  const totalChars = fullText.length;
  const text = fullText.slice(offset, offset + limit);
  const returnedChars = text.length;
  const hasMore = offset + returnedChars < totalChars;
  const nextOffset = hasMore ? offset + returnedChars : null;
  return {
    ...metadata,
    offset,
    limit,
    totalChars,
    returnedChars,
    hasMore,
    nextOffset,
    text,
  } satisfies PaginatedSlice;
}

function fetchMessages(threadId: string, source = "ops", env?: NodeJS.ProcessEnv) {
  const id = requireSafeId(threadId, "threadId");
  const q = encodeURIComponent(source);
  return api<unknown>(
    "GET",
    `/api/thread/${encodeURIComponent(id)}/list-messages?source=${q}`,
    undefined,
    env,
  );
}

export async function listMessages(
  threadId: string,
  source = "ops",
  env?: NodeJS.ProcessEnv,
  pagination?: PaginationOptions,
) {
  validatePagination(pagination);
  const data = await fetchMessages(threadId, source, env);
  return paginatePayload(data, pagination);
}

export interface InhouseThreadStatus {
  threadId: string;
  aiProcessing: boolean;
  action: string | null;
  threadStatus: string | null;
}

export interface WaitForThreadResult {
  threadId: string;
  completed: boolean;
  stalled?: boolean;
  action: string | null;
  threadStatus: string | null;
  aiProcessing: boolean;
  messages?: unknown;
  hint?: string;
}

/** Thread processing state from GET /api/thread/{id}/status. */
export async function getThreadStatus(
  threadId: string,
  env?: NodeJS.ProcessEnv,
): Promise<InhouseThreadStatus> {
  const id = requireSafeId(threadId, "threadId");
  const raw = await api<Record<string, unknown>>(
    "GET",
    `/api/thread/${encodeURIComponent(id)}/status`,
    undefined,
    env,
  );
  return {
    threadId: optionalString(raw.thread_id) ?? id,
    aiProcessing: Boolean(raw.ai_processing),
    action: optionalString(raw.action),
    threadStatus: optionalString(raw.thread_status),
  };
}

function clampWaitSeconds(seconds: number | undefined): number {
  if (seconds === undefined || !Number.isFinite(seconds)) return WAIT_DEFAULT_SECONDS;
  return Math.min(WAIT_MAX_SECONDS, Math.max(WAIT_MIN_SECONDS, Math.round(seconds)));
}

function isThreadFailed(status: InhouseThreadStatus): boolean {
  return (
    status.action?.toUpperCase() === "ERROR" || status.threadStatus?.toLowerCase() === "failed"
  );
}

function isThreadReady(status: InhouseThreadStatus): boolean {
  return !status.aiProcessing && status.action?.toUpperCase() !== "WAIT";
}

function isThreadStalled(status: InhouseThreadStatus): boolean {
  return (
    status.aiProcessing &&
    status.action?.toUpperCase() === "RECONNECT" &&
    (status.threadStatus === null || status.threadStatus.toLowerCase() === "unknown")
  );
}

/**
 * Poll GET /api/thread/{id}/status until AI processing completes or the clamped timeout
 * (5..50s, default 35s) elapses. Returns messages when ready, detects stalled RECONNECT threads,
 * or returns completed: false on timeout.
 */
export async function waitForThread(
  threadId: string,
  timeoutSeconds?: number,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WaitForThreadResult> {
  const id = requireSafeId(threadId, "threadId");
  const waitSeconds = clampWaitSeconds(timeoutSeconds);
  const deadline = Date.now() + waitSeconds * 1000;

  let status = await getThreadStatus(id, env);
  if (isThreadFailed(status)) {
    throw new ToolError(
      `Inhouse thread ${id} failed (action=${status.action ?? "none"}, status=${status.threadStatus ?? "none"})`,
    );
  }
  let stalledPolls = isThreadStalled(status) ? 1 : 0;

  while (!isThreadReady(status) && Date.now() < deadline) {
    await sleep(Math.min(WAIT_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
    status = await getThreadStatus(id, env);
    if (isThreadFailed(status)) {
      throw new ToolError(
        `Inhouse thread ${id} failed (action=${status.action ?? "none"}, status=${status.threadStatus ?? "none"})`,
      );
    }
    stalledPolls = isThreadStalled(status) ? stalledPolls + 1 : 0;
    if (stalledPolls >= WAIT_STALL_POLL_THRESHOLD) {
      return {
        threadId: id,
        completed: false,
        stalled: true,
        action: status.action,
        threadStatus: status.threadStatus,
        aiProcessing: status.aiProcessing,
        hint: `Inhouse thread ${id} appears stalled in aiProcessing/RECONNECT (status=${status.threadStatus ?? "unknown"}) without starting AI generation. Re-trigger the response or inspect the thread in https://platform.inhouse.app.`,
      };
    }
  }

  if (isThreadReady(status)) {
    const messages = await listMessages(id, "ops", env);
    return {
      threadId: id,
      completed: true,
      action: status.action,
      threadStatus: status.threadStatus,
      aiProcessing: status.aiProcessing,
      messages,
    };
  }

  return {
    threadId: id,
    completed: false,
    action: status.action,
    threadStatus: status.threadStatus,
    aiProcessing: status.aiProcessing,
    hint: `Inhouse is still processing thread ${id} after ${waitSeconds}s; call inhouse_thread_wait again to continue waiting.`,
  };
}

function fetchDocumentText(
  threadId: string,
  docId: string,
  version?: number | string,
  env?: NodeJS.ProcessEnv,
) {
  const id = requireSafeId(threadId, "threadId");
  const doc = requireSafeId(docId, "docId");
  let query = "";
  if (version !== undefined) {
    if (typeof version === "number") {
      if (!Number.isInteger(version) || version < 1) {
        throw new ToolError("version must be a positive integer");
      }
      query = `?version=${encodeURIComponent(String(version))}`;
    } else {
      const cleanVersion = version.trim();
      if (!SAFE_VERSION_RE.test(cleanVersion) || cleanVersion.includes("..")) {
        throw new ToolError("version has an invalid format");
      }
      query = `?version=${encodeURIComponent(cleanVersion)}`;
    }
  }
  return api<unknown>(
    "GET",
    `/api/thread/${encodeURIComponent(id)}/document/get-text/${encodeURIComponent(doc)}${query}`,
    undefined,
    env,
  );
}

/** Read document text from GET /api/thread/{id}/document/get-text/{docId}, slicing when requested or > 45k chars. */
export async function getDocumentText(
  threadId: string,
  docId: string,
  version?: number | string,
  env?: NodeJS.ProcessEnv,
  pagination?: PaginationOptions,
) {
  validatePagination(pagination);
  const data = await fetchDocumentText(threadId, docId, version, env);
  return paginatePayload(data, pagination);
}

/** Fetch an Inhouse document and write its extracted UTF-8 text to disk without returning full text over MCP. */
export async function saveDocumentText(
  threadId: string,
  docId: string,
  outPath: string,
  version?: number | string,
  env?: NodeJS.ProcessEnv,
): Promise<SaveDocumentResult> {
  const target = checkPath(outPath, undefined, "inhouse");
  if (isWithinRoot(target, opsHome()) || isWithinRoot(target, resolveOpsHome(env))) {
    throw new ToolError("path must not be under the ops home directory");
  }
  const data = await fetchDocumentText(threadId, docId, version, env);
  const { text } = extractTextPayload(data);
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const realParent = realpathSync(parent);
  if (isWithinRoot(realParent, opsHome()) || isWithinRoot(realParent, resolveOpsHome(env))) {
    throw new ToolError("path must not be under the ops home directory");
  }
  writeFileSync(target, text, "utf8");
  return {
    saved: true,
    path: target,
    bytes: Buffer.byteLength(text, "utf8"),
    chars: text.length,
    ...(version !== undefined ? { version } : {}),
  };
}

function makeScanSnippet(
  lineText: string,
  matchIndex?: number,
  maxChars = SCAN_SNIPPET_MAX_CHARS,
): string {
  const trimmed = lineText.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (matchIndex === undefined) {
    return `${trimmed.slice(0, maxChars - 1)}…`;
  }
  const leadingTrim = lineText.length - lineText.trimStart().length;
  const rel = Math.max(0, matchIndex - leadingTrim);
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, rel - half);
  let end = start + maxChars;
  if (end > trimmed.length) {
    end = trimmed.length;
    start = Math.max(0, end - maxChars);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < trimmed.length ? "…" : "";
  return `${prefix}${trimmed.slice(start, end)}${suffix}`;
}

const MUSTACHE_PLACEHOLDER_RE = /\{\{[^{}\r\n]{1,120}\}\}/g;
const BRACKET_PLACEHOLDER_RE = /\[[^[\]\r\n]{1,120}\]/g;
const LIST_PREFIX_RE = /^\s*(?:[-*+]|\d+[.)])\s+$/;
const TODO_MARKER_RE = /\b(TODO|FIXME|XXX)\b/gi;
const HASH_HEADING_RE = /^\s*(#{1,6})\s+(.+?)\s*$/;
const DRAFTING_HEADING_TEXT_RE =
  /\b(drafting\s+notes?|open\s+questions?|clarifying\s+questions?)\b/i;
const STANDALONE_DRAFTING_HEADING_RE =
  /^\s*(?:\*{1,2}|_{1,2})?(drafting\s+notes?|open\s+questions?|clarifying\s+questions?)(?:\s+(?:for|to|from|&|and)\b[^.!?\r\n]{0,60})?(?:\*{1,2}|_{1,2})?\s*:?\s*$/i;
const HORIZONTAL_RULE_RE = /^\s*(?:---+|\*\*\*+|===+)\s*$/;
const BULLET_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/;

function isMarkdownBracketNonPlaceholder(
  line: string,
  start: number,
  end: number,
  inner: string,
): boolean {
  if (!inner.trim() || inner.startsWith("^")) return true;
  const nextChar = line[end];
  if (nextChar === "(" || nextChar === "[") return true;
  if (start > 0 && line[start - 1] === "]") return true;
  const prefix = line.slice(0, start);
  if (nextChar === ":" && prefix.trim() === "") return true;
  if ((inner === " " || inner === "x" || inner === "X") && LIST_PREFIX_RE.test(prefix)) {
    return true;
  }
  return false;
}

function collectLinePlaceholders(line: string): { token: string; index: number }[] {
  const hits: { token: string; index: number }[] = [];
  MUSTACHE_PLACEHOLDER_RE.lastIndex = 0;
  let m: RegExpExecArray | null = MUSTACHE_PLACEHOLDER_RE.exec(line);
  while (m !== null) {
    hits.push({ token: m[0], index: m.index });
    m = MUSTACHE_PLACEHOLDER_RE.exec(line);
  }
  BRACKET_PLACEHOLDER_RE.lastIndex = 0;
  m = BRACKET_PLACEHOLDER_RE.exec(line);
  while (m !== null) {
    const token = m[0];
    const start = m.index;
    const end = start + token.length;
    const inner = token.slice(1, -1);
    if (!isMarkdownBracketNonPlaceholder(line, start, end, inner)) {
      hits.push({ token, index: start });
    }
    m = BRACKET_PLACEHOLDER_RE.exec(line);
  }
  hits.sort((a, b) => a.index - b.index);
  return hits;
}

function matchDraftingHeading(line: string): { heading: string; level: number } | null {
  const hashMatch = HASH_HEADING_RE.exec(line);
  if (hashMatch) {
    const hashes = hashMatch[1] ?? "";
    const headingText = hashMatch[2] ?? "";
    if (DRAFTING_HEADING_TEXT_RE.test(headingText)) {
      return { heading: makeScanSnippet(line), level: hashes.length };
    }
    return null;
  }
  if (STANDALONE_DRAFTING_HEADING_RE.test(line)) {
    return { heading: makeScanSnippet(line), level: 0 };
  }
  return null;
}

function scanRawDocumentText(text: string): {
  totalChars: number;
  placeholderCount: number;
  todoCount: number;
  draftingNoteCount: number;
  hasUnresolvedItems: boolean;
  truncatedScanItems: number;
  placeholders: DocumentScanPlaceholder[];
  todos: DocumentScanTodo[];
  draftingNotes: DocumentScanDraftingSection[];
} {
  const lines = text.split(/\r?\n/);
  const placeholderMap = new Map<string, DocumentScanPlaceholder>();
  let placeholderCount = 0;

  const todos: DocumentScanTodo[] = [];
  let todoCount = 0;

  const allSections: DocumentScanDraftingSection[] = [];
  let activeSection: {
    section: DocumentScanDraftingSection;
    level: number;
    sawBlank: boolean;
  } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const line = lines[i] ?? "";

    for (const hit of collectLinePlaceholders(line)) {
      placeholderCount += 1;
      const existing = placeholderMap.get(hit.token);
      if (existing) {
        existing.count += 1;
        if (existing.snippets.length < SCAN_MAX_PLACEHOLDER_SNIPPETS) {
          const snippet = makeScanSnippet(line, hit.index);
          if (!existing.snippets.some((s) => s.line === lineNum && s.text === snippet)) {
            existing.snippets.push({ line: lineNum, text: snippet });
          }
        }
      } else {
        placeholderMap.set(hit.token, {
          placeholder: hit.token,
          count: 1,
          snippets: [{ line: lineNum, text: makeScanSnippet(line, hit.index) }],
        });
      }
    }

    TODO_MARKER_RE.lastIndex = 0;
    let todoMatch = TODO_MARKER_RE.exec(line);
    while (todoMatch !== null) {
      todoCount += 1;
      if (todos.length < SCAN_MAX_ITEMS) {
        const marker = (todoMatch[1] ?? "TODO").toUpperCase() as DocumentScanTodo["marker"];
        todos.push({
          marker,
          line: lineNum,
          snippet: makeScanSnippet(line, todoMatch.index),
        });
      }
      todoMatch = TODO_MARKER_RE.exec(line);
    }

    const headingHit = matchDraftingHeading(line);
    if (headingHit) {
      const section: DocumentScanDraftingSection = {
        heading: headingHit.heading,
        line: lineNum,
        items: [],
      };
      allSections.push(section);
      activeSection = { section, level: headingHit.level, sawBlank: false };
      continue;
    }

    if (!activeSection) continue;

    if (HORIZONTAL_RULE_RE.test(line)) {
      activeSection = null;
      continue;
    }

    const otherHashHeading = HASH_HEADING_RE.exec(line);
    if (otherHashHeading) {
      const level = (otherHashHeading[1] ?? "").length;
      if (activeSection.level === 0 || level <= activeSection.level) {
        activeSection = null;
        continue;
      }
    }

    if (!line.trim()) {
      activeSection.sawBlank = true;
      continue;
    }

    const bulletMatch = BULLET_LINE_RE.exec(line);
    if (bulletMatch) {
      activeSection.sawBlank = false;
      activeSection.section.items.push({
        line: lineNum,
        text: makeScanSnippet(bulletMatch[1] ?? line),
      });
      continue;
    }

    if (activeSection.level === 0 && activeSection.sawBlank) {
      activeSection = null;
      continue;
    }

    activeSection.sawBlank = false;
    activeSection.section.items.push({
      line: lineNum,
      text: makeScanSnippet(line),
    });
  }

  const sortedPlaceholders = [...placeholderMap.values()].sort((a, b) => b.count - a.count);
  const placeholders = sortedPlaceholders.slice(0, SCAN_MAX_ITEMS);
  const omittedPlaceholders = Math.max(0, sortedPlaceholders.length - placeholders.length);
  const omittedTodos = Math.max(0, todoCount - todos.length);

  let draftingNoteCount = 0;
  let remainingNoteItems = SCAN_MAX_ITEMS;
  const draftingNotes: DocumentScanDraftingSection[] = [];
  let omittedNoteItems = 0;

  for (const section of allSections) {
    draftingNoteCount += Math.max(1, section.items.length);
    if (section.items.length === 0) {
      if (remainingNoteItems > 0) {
        draftingNotes.push(section);
        remainingNoteItems -= 1;
      } else {
        omittedNoteItems += 1;
      }
      continue;
    }
    if (remainingNoteItems <= 0) {
      omittedNoteItems += section.items.length;
      continue;
    }
    const keptItems = section.items.slice(0, remainingNoteItems);
    omittedNoteItems += section.items.length - keptItems.length;
    remainingNoteItems -= keptItems.length;
    draftingNotes.push({
      heading: section.heading,
      line: section.line,
      items: keptItems,
    });
  }

  const hasUnresolvedItems = placeholderCount > 0 || todoCount > 0 || draftingNoteCount > 0;
  const truncatedScanItems = omittedPlaceholders + omittedTodos + omittedNoteItems;

  return {
    totalChars: text.length,
    placeholderCount,
    todoCount,
    draftingNoteCount,
    hasUnresolvedItems,
    truncatedScanItems,
    placeholders,
    todos,
    draftingNotes,
  };
}

/**
 * Fetch full document text in memory without MCP output truncation and deterministically extract
 * placeholders, TODO/FIXME/XXX markers, and Drafting Notes / Open Questions / Clarifying Questions.
 */
export async function scanDocumentText(
  threadId: string,
  docId: string,
  version?: number | string,
  env?: NodeJS.ProcessEnv,
): Promise<DocumentScanResult> {
  const id = requireSafeId(threadId, "threadId");
  const doc = requireSafeId(docId, "docId");
  const data = await fetchDocumentText(id, doc, version, env);
  const { text, metadata } = extractTextPayload(data);
  const title = optionalString(metadata.title);
  const scanned = scanRawDocumentText(text);
  return {
    threadId: id,
    docId: doc,
    ...(version !== undefined ? { version } : {}),
    ...(title ? { title: title.slice(0, SCAN_SNIPPET_MAX_CHARS) } : {}),
    ...scanned,
  };
}

interface PresignResponse {
  url?: string;
  upload_url?: string;
  presigned_url?: string;
  storage_id?: string;
  id?: string;
  attachment_id?: string;
  /** S3 browser POST policy fields when present; upload with multipart POST, not PUT. */
  upload_fields?: Record<string, string>;
  [key: string]: unknown;
}

function pickUploadUrl(data: PresignResponse): string {
  const url =
    (typeof data.url === "string" && data.url) ||
    (typeof data.upload_url === "string" && data.upload_url) ||
    (typeof data.presigned_url === "string" && data.presigned_url) ||
    (typeof data.presignedUrl === "string" && data.presignedUrl);
  if (!url) throw new ToolError("presign response missing upload URL");
  return url;
}

function pickStorageId(data: PresignResponse): string {
  const id =
    (typeof data.storage_id === "string" && data.storage_id) ||
    (typeof data.id === "string" && data.id) ||
    (typeof data.attachment_id === "string" && data.attachment_id);
  if (!id) throw new ToolError("presign response missing storage id");
  return requireSafeId(id, "storageId");
}

interface AttachmentCompleteResponse {
  upload_confirmed?: unknown;
  status?: unknown;
  error?: unknown;
  message?: unknown;
}

interface AttachmentStatusResponse {
  status?: unknown;
  error?: unknown;
  message?: unknown;
}

/** Infer MIME type from a file name extension, defaulting to application/octet-stream. */
export function mimeTypeForFileName(fileName: string): string {
  const ext = extname(fileName.trim()).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function isAttachmentFailed(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized === "failed" || normalized === "error" || normalized === "rejected";
}

function attachmentFailureError(
  status: string,
  detail: string | null,
  fileName: string,
  mime: string,
): ToolError {
  return new ToolError(
    `attachment processing failed (${status}) for ${fileName} (${mime})${detail ? `: ${detail}` : ""}`,
  );
}

function isAttachmentPending(status: string): boolean {
  const normalized = status.toLowerCase();
  return normalized === "pending" || normalized === "processing";
}

async function uploadPresignedBytes(
  uploadUrl: string,
  bytes: Uint8Array,
  fileName: string,
  fields: Record<string, string> | undefined,
): Promise<void> {
  const mime = mimeTypeForFileName(fileName);
  const entries = fields && typeof fields === "object" ? Object.entries(fields) : [];
  if (entries.length > 0) {
    const form = new FormData();
    for (const [key, value] of entries) {
      form.append(key, String(value));
    }
    // S3 POST policies require the file field after policy form fields.
    form.append("file", new Blob([new Uint8Array(bytes)], { type: mime }), fileName);
    const res = await fetch(uploadUrl, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }).catch((err: Error) => {
      throw new ToolError(`upload POST failed: ${err.message}`);
    });
    if (!res.ok) throw new ToolError(`upload returned ${res.status}`);
    return;
  }

  const res = await fetch(uploadUrl, {
    method: "PUT",
    body: new Uint8Array(bytes),
    headers: { "Content-Type": mime },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err: Error) => {
    throw new ToolError(`upload PUT failed: ${err.message}`);
  });
  if (!res.ok) throw new ToolError(`upload returned ${res.status}`);
}

/** Presign, upload bytes (S3 POST policy or PUT), complete, and poll attachment status until ready. */
export async function uploadFile(
  absolutePath: string,
  name: string | undefined,
  env?: NodeJS.ProcessEnv,
): Promise<{ storageId: string; name: string; bytes: number; status: string }> {
  const real = realpathSync(absolutePath);
  if (isWithinRoot(real, opsHome()) || isWithinRoot(real, resolveOpsHome(env))) {
    throw new ToolError("path must not be under the ops home directory");
  }
  const st = statSync(real);
  if (!st.isFile()) throw new ToolError("path is not a file");
  if (st.size > UPLOAD_MAX_BYTES) {
    throw new ToolError(`file larger than ${UPLOAD_MAX_BYTES} bytes`);
  }
  const fileName = (name?.trim() || basename(real)).trim();
  if (!fileName || /[/\\]/.test(fileName) || fileName.includes("..")) {
    throw new ToolError("file name must be a plain filename without path separators");
  }
  const raw = await api<PresignResponse | { data: PresignResponse }>(
    "POST",
    "/api/get-presigned-upload-url",
    { file_name: fileName },
    env,
  );
  const data = (
    "data" in raw && raw.data && typeof raw.data === "object" ? raw.data : raw
  ) as PresignResponse;
  const uploadUrl = pickUploadUrl(data);
  const storageId = pickStorageId(data);
  const mime = mimeTypeForFileName(fileName);
  await uploadPresignedBytes(uploadUrl, readFileSync(real), fileName, data.upload_fields);
  const complete = await api<AttachmentCompleteResponse | null>(
    "POST",
    `/api/attachments/${encodeURIComponent(storageId)}/complete`,
    null,
    env,
  );
  if (complete && complete.upload_confirmed === false && !optionalString(complete.status)) {
    throw new ToolError(`attachment upload ${storageId} was not confirmed`);
  }

  let status = optionalString(complete?.status) ?? "ready";
  if (isAttachmentFailed(status)) {
    const detail = optionalString(complete?.error) ?? optionalString(complete?.message);
    throw attachmentFailureError(status, detail, fileName, mime);
  }

  if (isAttachmentPending(status)) {
    const deadline = Date.now() + ATTACHMENT_POLL_TIMEOUT_MS;
    while (isAttachmentPending(status) && Date.now() < deadline) {
      await sleep(Math.min(ATTACHMENT_POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())));
      const check = await api<AttachmentStatusResponse | null>(
        "GET",
        `/api/${encodeURIComponent(storageId)}/check-attachment-status`,
        undefined,
        env,
      );
      const nextStatus = optionalString(check?.status);
      if (nextStatus) status = nextStatus;
      if (isAttachmentFailed(status)) {
        const detail = optionalString(check?.error) ?? optionalString(check?.message);
        throw attachmentFailureError(status, detail, fileName, mime);
      }
    }
    if (isAttachmentPending(status)) {
      throw new ToolError(
        `attachment ${storageId} is still ${status} after ${ATTACHMENT_POLL_TIMEOUT_MS / 1000}s`,
      );
    }
  }

  return { storageId, name: fileName, bytes: st.size, status };
}

/** Map https API origin to the SPA websocket base (wss://host). */
export function websocketBase(apiBase: string): string {
  const url = new URL(apiBase);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  return url.origin;
}

/** Random id matching the SPA's createMessage trigger_ws_message_id. */
export function triggerId(): string {
  return (Math.random() + 1).toString(36).substring(2, 8);
}

export interface CreateThreadFrame {
  action: "chat/create-thread";
  payload: {
    gpt_context_id?: string;
  };
  trigger_ws_message_id: string;
}

/** Build the SPA websocket frame for opening a new Inhouse thread. */
export function buildCreateThreadFrame(
  gptContextId?: string,
  id: string = triggerId(),
): CreateThreadFrame {
  const payload: CreateThreadFrame["payload"] = {};
  if (gptContextId?.trim()) payload.gpt_context_id = gptContextId.trim();
  return {
    action: "chat/create-thread",
    payload,
    trigger_ws_message_id: id,
  };
}

export interface TriggerAiResponseFrame {
  action: "chat/trigger-ai-response";
  payload: {
    thread_id: string;
    last_message_id: string;
    button_click_type: string | null;
    local_time: string;
    timezone?: string;
  };
  trigger_ws_message_id: string;
}

function formatLocalIsoTime(now: Date = new Date()): string {
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const pad = (n: number) => String(Math.floor(Math.abs(n))).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}${sign}${pad(offsetMin / 60)}:${pad(offsetMin % 60)}`;
}

/** Build the SPA websocket frame that triggers AI generation after `message_added`. */
export function buildTriggerAiResponseFrame(
  threadId: string,
  lastMessageId: string,
  buttonClickType: string | null = null,
  id: string = triggerId(),
  now: Date = new Date(),
): TriggerAiResponseFrame {
  let timeZone: string | undefined;
  try {
    timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    timeZone = undefined;
  }
  return {
    action: "chat/trigger-ai-response",
    payload: {
      thread_id: threadId,
      last_message_id: lastMessageId,
      button_click_type: buttonClickType,
      local_time: formatLocalIsoTime(now),
      ...(timeZone ? { timezone: timeZone } : {}),
    },
    trigger_ws_message_id: id,
  };
}

function extractLastUserMessageId(messages: unknown): string | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const candidates = messages
    .filter((item): item is Record<string, unknown> => {
      if (!isRecord(item)) return false;
      const id = optionalString(item.id);
      if (!id) return false;
      return item.is_user_message === true || item.message_type === "attachment";
    })
    .sort((a, b) => {
      const ta = typeof a.created_at === "string" ? Date.parse(a.created_at) : 0;
      const tb = typeof b.created_at === "string" ? Date.parse(b.created_at) : 0;
      return (Number.isNaN(ta) ? 0 : ta) - (Number.isNaN(tb) ? 0 : tb);
    });
  const latest = candidates[candidates.length - 1];
  return latest ? optionalString(latest.id) : null;
}

function extractLastMessageIdFromAck(data: Record<string, unknown>): string | null {
  const payload = isRecord(data.payload) ? data.payload : null;
  if (!payload) return null;
  const fromNew = extractLastUserMessageId(payload.new_messages);
  if (fromNew) return fromNew;
  return optionalString(payload.message_id) ?? optionalString(payload.last_message_id);
}

function isAiProgressFrame(
  data: Record<string, unknown>,
  action: string,
  payloadType: string,
  triggerIdValue: string,
): boolean {
  if (
    action === "chat/new-message-available" ||
    action === "chat/trigger-ai-response" ||
    payloadType === "trigger_ai_response"
  ) {
    return true;
  }
  const msgTrigger =
    typeof data.trigger_ws_message_id === "string" ? data.trigger_ws_message_id : "";
  if (msgTrigger === triggerIdValue) return true;
  const payload = isRecord(data.payload) ? data.payload : null;
  const newMessages = payload && Array.isArray(payload.new_messages) ? payload.new_messages : [];
  return newMessages.some(
    (m) =>
      isRecord(m) &&
      (m.trigger_id === triggerIdValue ||
        m.message_type === "update_loading_message" ||
        m.message_type === "text_delta" ||
        m.message_type === "document" ||
        m.is_user_message === false),
  );
}

export interface AddMessageFrame {
  action: "chat/add-message";
  payload: {
    thread_id: string;
    message: string;
    reference_doc_storage_ids?: string[];
  };
  trigger_ws_message_id: string;
}

/** Build the undocumented SPA websocket frame for posting into an existing thread. */
export function buildAddMessageFrame(
  threadId: string,
  message: string,
  storageIds?: string[],
  id: string = triggerId(),
): AddMessageFrame {
  const payload: AddMessageFrame["payload"] = {
    thread_id: threadId,
    message,
  };
  if (storageIds?.length) payload.reference_doc_storage_ids = storageIds;
  return {
    action: "chat/add-message",
    payload,
    trigger_ws_message_id: id,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function wsPayloadType(data: Record<string, unknown>): string {
  return isRecord(data.payload) ? (optionalString(data.payload.type) ?? "") : "";
}

function wsStatusCode(data: Record<string, unknown>): number | null {
  return typeof data.status_code === "number" && Number.isFinite(data.status_code)
    ? data.status_code
    : null;
}

function wsFailedStatus(data: Record<string, unknown>): boolean {
  const code = wsStatusCode(data);
  return code !== null && code >= 400;
}

function extractFrameErrors(data: Record<string, unknown>): string[] {
  const payload = isRecord(data.payload) ? data.payload : null;
  const payloadType = wsPayloadType(data);
  const failed =
    wsFailedStatus(data) ||
    data.action === "chat/thread-not-created" ||
    payloadType === "thread_not_created" ||
    payloadType === "error";

  const parts: string[] = [];
  const pushUnique = (value: string | null | undefined): void => {
    if (value && !parts.includes(value)) parts.push(value);
  };

  pushUnique(optionalString(data.error));
  pushUnique(optionalString(data.detail));
  const topMsg = optionalString(data.message);
  if (topMsg && failed) pushUnique(topMsg);

  if (payload) {
    pushUnique(optionalString(payload.error));
    pushUnique(optionalString(payload.reason));
    pushUnique(optionalString(payload.code));
    pushUnique(optionalString(payload.detail));
    const msg = optionalString(payload.message);
    if (
      msg &&
      (failed || /error|fail|denied|limit|unauthori|forbidden|401|403|expired|invalid/i.test(msg))
    ) {
      pushUnique(msg);
    }
  }

  if (parts.length === 0 && wsFailedStatus(data)) {
    const code = wsStatusCode(data);
    parts.push(payloadType ? `${payloadType} (status ${code})` : `status ${code}`);
  }
  return parts;
}

function frameError(data: Record<string, unknown>): string | null {
  const parts = extractFrameErrors(data);
  return parts.length > 0 ? parts.join(": ") : null;
}

function createThreadErrorDetail(data: Record<string, unknown>): string | null {
  const parts = extractFrameErrors(data);
  if (parts.length > 0) return parts.join(": ");
  const event = optionalString(data.action) ?? wsPayloadType(data);
  return event === "chat/thread-not-created" || event === "thread_not_created" ? event : null;
}

interface WsRequestContext<T> {
  action: string;
  payloadType: string;
  event: string;
  failed: boolean;
  trigger: string;
  ep: Endpoint;
  send: (frame: object) => void;
  resetTimeout: (ms: number, onTimeout?: () => T) => void;
  finish: (value: T) => void;
  fail: (err: Error) => void;
}

interface WsRequestOptions<T> {
  env: NodeJS.ProcessEnv;
  frame: { action: string; trigger_ws_message_id: string };
  timeoutMs: number;
  timeoutLabel: string;
  onMessage: (data: Record<string, unknown>, ctx: WsRequestContext<T>) => void;
  onAfterSendClose?: (triggerId: string) => T;
  onAfterSendTimeout?: (triggerId: string) => T;
}

async function sendWsFrame<T>(opts: WsRequestOptions<T>): Promise<T> {
  const ep = requireEndpoint(opts.env);
  if (typeof WebSocket === "undefined") {
    throw new ToolError("WebSocket is not available in this Node runtime");
  }
  const url = `${websocketBase(ep.base)}/ws?token=${encodeURIComponent(ep.token)}`;
  const trigger = opts.frame.trigger_ws_message_id;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let opened = false;
    let sent = false;
    let customTimeoutFallback: (() => T) | undefined;
    const ws = new WebSocket(url);

    const closeWs = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };

    const finish = (result: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeWs();
      resolve(result);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      closeWs();
      reject(err);
    };

    const onTimer = () => {
      if (customTimeoutFallback) {
        finish(customTimeoutFallback());
        return;
      }
      if (sent && opts.onAfterSendTimeout) {
        finish(opts.onAfterSendTimeout(trigger));
        return;
      }
      fail(new ToolError(`websocket ${opts.timeoutLabel} timed out after ${opts.timeoutMs}ms`));
    };

    let timer = setTimeout(onTimer, opts.timeoutMs);

    const resetTimeout = (ms: number, onTimeout?: () => T) => {
      if (settled) return;
      clearTimeout(timer);
      customTimeoutFallback = onTimeout;
      timer = setTimeout(onTimer, ms);
    };

    const sendFrame = (nextFrame: object) => {
      if (settled) return;
      try {
        ws.send(JSON.stringify(nextFrame));
      } catch (err) {
        fail(new ToolError(`websocket send failed: ${(err as Error).message}`));
      }
    };

    ws.addEventListener("open", () => {
      opened = true;
      try {
        ws.send(JSON.stringify(opts.frame));
        sent = true;
      } catch (err) {
        fail(new ToolError(`websocket send failed: ${(err as Error).message}`));
      }
    });

    ws.addEventListener("message", (event) => {
      let data: unknown;
      try {
        data = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!isRecord(data)) return;
      const action = typeof data.action === "string" ? data.action : "";
      const payloadType = wsPayloadType(data);
      const eventName = action || payloadType;
      const failed = wsFailedStatus(data);
      const msgTrigger =
        typeof data.trigger_ws_message_id === "string" ? data.trigger_ws_message_id : "";
      opts.onMessage(data, {
        action,
        payloadType,
        event: eventName,
        failed,
        trigger: msgTrigger,
        ep,
        send: sendFrame,
        resetTimeout,
        finish,
        fail,
      });
    });

    ws.addEventListener("error", () => {
      fail(
        new ToolError(
          opened ? "websocket error after open" : `websocket connect failed (${url.split("?")[0]})`,
        ),
      );
    });

    ws.addEventListener("close", () => {
      if (settled) return;
      if (sent && opts.onAfterSendClose) {
        finish(opts.onAfterSendClose(trigger));
        return;
      }
      fail(
        new ToolError(
          sent
            ? `websocket closed before Inhouse confirmed ${opts.timeoutLabel}`
            : "websocket closed before open",
        ),
      );
    });
  });
}

export interface CreateThreadResult {
  threadId: string;
  title: string | null;
  gptContextId: string | null;
  triggerId: string;
  ackAction: string;
}

/**
 * Create a new Inhouse thread over the SPA websocket (`chat/create-thread`),
 * await `chat/thread-created`, and optionally update its title via REST.
 */
export async function createThread(
  title?: string,
  gptContextId?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CreateThreadResult> {
  const contextId =
    gptContextId !== undefined ? requireSafeId(gptContextId, "gptContextId") : undefined;
  const cleanTitle = title?.trim() || undefined;
  const frame = buildCreateThreadFrame(contextId);

  const created = await sendWsFrame<{ threadId: string; ackAction: string }>({
    env,
    frame,
    timeoutMs: CREATE_THREAD_TIMEOUT_MS,
    timeoutLabel: "thread creation",
    onMessage: (data, { action, payloadType, event, failed, trigger, ep, finish, fail }) => {
      const matchesTrigger = !trigger || trigger === frame.trigger_ws_message_id;
      const isCreatedAck =
        (action === "chat/thread-created" || payloadType === "chat_created") &&
        matchesTrigger &&
        !failed;
      if (isCreatedAck) {
        const payload = isRecord(data.payload) ? data.payload : null;
        const rawId =
          payload && typeof payload.thread_id === "string" ? payload.thread_id.trim() : "";
        if (!rawId) {
          fail(new ToolError("Inhouse thread-created response missing thread_id"));
          return;
        }
        try {
          finish({ threadId: requireSafeId(rawId, "threadId"), ackAction: event });
        } catch (err) {
          fail(err as Error);
        }
        return;
      }

      const isExplicitRejection =
        (action === "chat/thread-not-created" || payloadType === "thread_not_created") &&
        matchesTrigger;
      if (
        isExplicitRejection ||
        trigger === frame.trigger_ws_message_id ||
        action === "chat/create-thread"
      ) {
        const detail = createThreadErrorDetail(data);
        if (detail) {
          const suffix = authErrorSuffix(detail, ep.source, wsStatusCode(data));
          const prefix =
            action === "chat/thread-not-created" || payloadType === "thread_not_created"
              ? `Inhouse could not create thread (${event})`
              : "Inhouse rejected thread creation";
          const msg = detail === event ? prefix : `${prefix}: ${detail}`;
          fail(new ToolError(`${msg}${suffix}`));
        }
      }
    },
  });

  if (cleanTitle) {
    await api(
      "POST",
      `/api/thread/${encodeURIComponent(created.threadId)}/update-title`,
      { title: cleanTitle },
      env,
    );
  }

  return {
    threadId: created.threadId,
    title: cleanTitle ?? null,
    gptContextId: contextId ?? null,
    triggerId: frame.trigger_ws_message_id,
    ackAction: created.ackAction,
  };
}

export interface ThreadReplyResult {
  threadId: string;
  triggerId: string;
  acknowledged: boolean;
  ackAction: string | null;
  lastMessageId?: string | null;
  aiTriggered?: boolean;
  triggerResponseId?: string | null;
}

async function findMessageInThread(
  threadId: string,
  needle: string,
  env: NodeJS.ProcessEnv,
): Promise<{ found: boolean; lastMessageId: string | null }> {
  try {
    const raw = await fetchMessages(threadId, "ops", env);
    if (!JSON.stringify(raw).includes(needle)) {
      return { found: false, lastMessageId: null };
    }
    const messages = isRecord(raw) && Array.isArray(raw.messages) ? raw.messages : raw;
    return { found: true, lastMessageId: extractLastUserMessageId(messages) };
  } catch {
    return { found: false, lastMessageId: null };
  }
}

/**
 * Send `chat/trigger-ai-response` for an existing saved user/attachment message so the Inhouse
 * backend starts AI generation instead of remaining in `messaging_disabled` / `RECONNECT`.
 */
export async function triggerAiResponse(
  threadId: string,
  lastMessageId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ triggered: boolean; triggerResponseId: string }> {
  const id = requireSafeId(threadId, "threadId");
  const msgId = requireSafeId(lastMessageId, "lastMessageId");
  const frame = buildTriggerAiResponseFrame(id, msgId);
  const done = () => ({ triggered: true, triggerResponseId: frame.trigger_ws_message_id });
  return sendWsFrame<{ triggered: boolean; triggerResponseId: string }>({
    env,
    frame,
    timeoutMs: TRIGGER_CONFIRM_TIMEOUT_MS,
    timeoutLabel: "trigger-ai-response",
    onAfterSendClose: done,
    onAfterSendTimeout: done,
    onMessage: (data, { action, payloadType, failed, trigger, ep, finish, fail }) => {
      const err = frameError(data);
      if (
        err &&
        (trigger === frame.trigger_ws_message_id || action === "chat/trigger-ai-response")
      ) {
        const suffix = authErrorSuffix(err, ep.source, wsStatusCode(data));
        fail(new ToolError(`Inhouse rejected trigger-ai-response: ${err}${suffix}`));
        return;
      }
      if (!failed && isAiProgressFrame(data, action, payloadType, frame.trigger_ws_message_id)) {
        finish(done());
      }
    },
  });
}

/**
 * Post a user message into an existing Inhouse thread over the SPA websocket
 * (`wss://…/ws?token=`), matching `chat/add-message`, and immediately send
 * `chat/trigger-ai-response` with the saved message id on the same websocket so
 * AI generation starts instead of leaving the thread wedged in `RECONNECT`.
 */
export async function replyToThread(
  threadId: string,
  message: string,
  storageIds?: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<ThreadReplyResult> {
  const id = requireSafeId(threadId, "threadId");
  const text = message.trim();
  if (!text) throw new ToolError("message is empty");
  if (text.length > REPLY_MAX_CHARS) {
    throw new ToolError(`message longer than ${REPLY_MAX_CHARS} characters`);
  }
  const rawIds = storageIds ?? [];
  if (rawIds.length > STORAGE_ID_MAX) {
    throw new ToolError(`at most ${STORAGE_ID_MAX} reference_doc_storage_ids`);
  }
  const ids = rawIds
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => requireSafeId(s, "storageId"));

  const frame = buildAddMessageFrame(id, text, ids.length ? ids : undefined);
  const needle = text.length > 80 ? text.slice(0, 80) : text;

  let ackedEvent: string | null = null;
  let ackedLastMessageId: string | null = null;
  let triggerResponseId: string | null = null;

  const currentResult = (triggerIdValue: string): ThreadReplyResult =>
    ackedEvent !== null
      ? {
          threadId: id,
          triggerId: triggerIdValue,
          acknowledged: true,
          ackAction: ackedEvent,
          lastMessageId: ackedLastMessageId,
          aiTriggered: triggerResponseId !== null,
          triggerResponseId,
        }
      : {
          threadId: id,
          triggerId: triggerIdValue,
          acknowledged: false,
          ackAction: null,
        };

  const wsResult = await sendWsFrame<ThreadReplyResult>({
    env,
    frame,
    timeoutMs: REPLY_TIMEOUT_MS,
    timeoutLabel: "reply",
    onAfterSendClose: currentResult,
    onAfterSendTimeout: currentResult,
    onMessage: (
      data,
      { action, payloadType, event, failed, trigger, ep, send, resetTimeout, finish, fail },
    ) => {
      const err = frameError(data);
      if (triggerResponseId !== null) {
        if (err && (trigger === triggerResponseId || action === "chat/trigger-ai-response")) {
          const suffix = authErrorSuffix(err, ep.source, wsStatusCode(data));
          fail(new ToolError(`Inhouse rejected trigger-ai-response: ${err}${suffix}`));
          return;
        }
        if (!failed && isAiProgressFrame(data, action, payloadType, triggerResponseId)) {
          finish(currentResult(frame.trigger_ws_message_id));
        }
        return;
      }

      if (err && (trigger === frame.trigger_ws_message_id || action === "chat/add-message")) {
        const suffix = authErrorSuffix(err, ep.source, wsStatusCode(data));
        fail(new ToolError(`Inhouse rejected the reply: ${err}${suffix}`));
        return;
      }
      const acked =
        trigger === frame.trigger_ws_message_id &&
        !failed &&
        (action === "chat/message-added" ||
          action === "message_added" ||
          action === "new_message" ||
          action.endsWith("/message-added") ||
          payloadType === "message_added" ||
          payloadType === "new_message");
      if (acked) {
        ackedEvent = event;
        ackedLastMessageId = extractLastMessageIdFromAck(data);
        if (!ackedLastMessageId) {
          finish(currentResult(frame.trigger_ws_message_id));
          return;
        }
        const triggerFrame = buildTriggerAiResponseFrame(id, ackedLastMessageId);
        triggerResponseId = triggerFrame.trigger_ws_message_id;
        send(triggerFrame);
        resetTimeout(TRIGGER_CONFIRM_TIMEOUT_MS, () => currentResult(frame.trigger_ws_message_id));
      }
    },
  });

  if (wsResult.acknowledged) return wsResult;

  for (let i = 0; i < 8; i++) {
    const found = await findMessageInThread(id, needle, env);
    if (found.found) {
      let fallbackTriggerId: string | null = null;
      if (found.lastMessageId) {
        try {
          const triggered = await triggerAiResponse(id, found.lastMessageId, env);
          fallbackTriggerId = triggered.triggerResponseId;
        } catch {
          // Message is persisted; caller can inspect status via inhouse_thread_wait.
        }
      }
      return {
        ...wsResult,
        acknowledged: true,
        ackAction: wsResult.ackAction ?? "list-messages",
        ...(found.lastMessageId ? { lastMessageId: found.lastMessageId } : {}),
        ...(fallbackTriggerId ? { aiTriggered: true, triggerResponseId: fallbackTriggerId } : {}),
      };
    }
    await sleep(750);
  }

  throw new ToolError(
    "reply was sent on the websocket but Inhouse did not acknowledge it (no chat/message-added and message not visible in list-messages yet)",
  );
}
