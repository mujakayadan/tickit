import { resolvePersonaEnv } from "../env.ts";
import { redact } from "../lib/core/redact.ts";
import type { AvatarJobError } from "../types.ts";

const PROVIDER_SECRET_ENV_VARS = ["HEYGEN_API_KEY", "TAVUS_API_KEY", "ELEVENLABS_API_KEY"] as const;

const URL_QUERY_RE = /(\bhttps?:\/\/[^\s"'<>?#]+)\?(\[REDACTED:[a-z-]+\]|[^\s"'<>#)\]]+)/gi;
const SK_API_KEY_RE = /\bsk_[A-Za-z0-9_-]{16,}\b/g;
const HEADER_OR_KV_SECRET_RE =
  /(\b(?:x-api-key|xi-api-key|authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|token|password|passwd|signature|sig)\s*[:=]\s*(?:(?:Bearer|Basic|Token)\s+)?)([^\s"',;}\])]{4,})/gi;

const MAX_CODE_CHARS = 120;
const MAX_MESSAGE_CHARS = 500;
const MAX_DETAIL_CHARS = 1000;

export interface RawProviderErrorInput {
  error?: unknown;
  code?: unknown;
  message?: unknown;
  detail?: unknown;
  statusDetails?: unknown;
}

function scrubEnvSecrets(text: string): string {
  let out = text;
  for (const envVar of PROVIDER_SECRET_ENV_VARS) {
    const val = resolvePersonaEnv(envVar);
    if (val && val.length >= 6 && out.includes(val)) {
      out = out.split(val).join("[REDACTED:provider-key]");
    }
  }
  return out;
}

/** Redact secrets, API keys, auth headers, and URL query strings from diagnostic text. */
export function sanitizeErrorText(raw: string, maxChars = MAX_DETAIL_CHARS): string {
  const cleaned = raw.replace(/\0/g, "").trim();
  if (!cleaned) return "";

  let out = scrubEnvSecrets(cleaned);
  out = redact(out);
  out = out.replace(URL_QUERY_RE, (_match, base: string, query: string) =>
    query.startsWith("[REDACTED:") ? `${base}?${query}` : `${base}?[REDACTED:url-query]`,
  );
  out = out.replace(SK_API_KEY_RE, "[REDACTED:api-key]");
  out = out.replace(HEADER_OR_KV_SECRET_RE, (_match, prefix: string, value: string) =>
    value.startsWith("[REDACTED:") ? `${prefix}${value}` : `${prefix}[REDACTED:secret]`,
  );

  if (out.length <= maxChars) return out;
  return `${out.slice(0, maxChars - 1)}…`;
}

function toStringValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : undefined;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value && typeof value === "object") {
    try {
      const serialized = JSON.stringify(value);
      return serialized && serialized !== "{}" && serialized !== "[]" ? serialized : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Extract and sanitize provider error details into `{ code?, message, detail? }`. */
export function extractProviderJobError(input: RawProviderErrorInput): AvatarJobError | undefined {
  const errObj = asRecord(input.error);
  const errStr = typeof input.error === "string" ? toStringValue(input.error) : undefined;

  const rawCode = toStringValue(errObj?.code ?? errObj?.error_code) ?? toStringValue(input.code);
  const rawMessage =
    errStr ??
    toStringValue(errObj?.message ?? errObj?.error_message ?? errObj?.msg) ??
    toStringValue(input.message);
  const rawDetail =
    toStringValue(errObj?.detail ?? errObj?.details ?? errObj?.description ?? errObj?.reason) ??
    toStringValue(input.detail) ??
    toStringValue(input.statusDetails);

  const code = rawCode ? sanitizeErrorText(rawCode, MAX_CODE_CHARS) : undefined;
  let message = rawMessage ? sanitizeErrorText(rawMessage, MAX_MESSAGE_CHARS) : undefined;
  let detail = rawDetail ? sanitizeErrorText(rawDetail, MAX_DETAIL_CHARS) : undefined;

  if (!message && detail) {
    message = sanitizeErrorText(detail, MAX_MESSAGE_CHARS);
    detail = undefined;
  }
  if (!message && code) {
    message = `Provider render failed (${code})`;
  }
  if (!message && errObj) {
    const fallback = toStringValue(errObj);
    if (fallback) {
      message = sanitizeErrorText(fallback, MAX_MESSAGE_CHARS);
    }
  }
  if (!message) return undefined;

  if (detail && detail === message) {
    detail = undefined;
  }

  return {
    ...(code ? { code } : {}),
    message,
    ...(detail ? { detail } : {}),
  };
}

/** Sanitize an already-structured or string job error (defense in depth). */
export function sanitizeProviderJobError(
  error: AvatarJobError | string | undefined,
): AvatarJobError | undefined {
  if (!error) return undefined;
  return extractProviderJobError({ error });
}
