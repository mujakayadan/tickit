// GENERATED from packages/core/verification-mail.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
/**
 * Prompt-injection-safe extractor for signup/login verification emails.
 * Validates sender domain and returns only OTP codes and same-domain HTTPS verification links,
 * stripping all surrounding untrusted email prose.
 */

const EMAIL_ADDR_RE = /<([^<>\s@]+@[^<>\s@]+)>|([^\s<>"',;@]+@[^\s<>"',;@]+)/;
const URL_RE = /https:\/\/[^\s<>"'()[\]{}]+/gi;
const CUE_CODE_RE =
  /(?:verification|verify|confirm(?:ation)?|security|one[- ]?time|passcode|otp|login|sign[- ]?in|auth(?:entication)?|code|pin)\b[^\n\r0-9]{0,40}\b(\d{4,8})\b/gi;
const STANDALONE_SIX_DIGIT_RE = /\b(\d{6})\b/g;
const VERIFY_LINK_HINT_RE =
  /verify|confirm|activate|auth|magic|login|sign[-_]?in|token|callback|register|invite|accept|email|code|validate/i;
const EXCLUDED_LINK_RE =
  /\/(?:unsubscribe|opt-?out|privacy|terms|legal|support|help|preferences|settings)(?:[/?#]|$)|\.(?:png|jpe?g|gif|svg|webp|ico|css|js)(?:[?#]|$)/i;

function normalizeDomain(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, "");
}

/** True when a hostname is equal to or a subdomain of `expectedDomain`. */
export function hostMatchesDomain(hostname: string, expectedDomain: string): boolean {
  const host = normalizeDomain(hostname);
  const want = normalizeDomain(expectedDomain);
  if (!host || !want) return false;
  return host === want || host.endsWith(`.${want}`);
}

/** True when the From header address belongs to `expectedDomain` (exact or subdomain). */
export function matchesSenderDomain(fromHeader: string, expectedDomain: string): boolean {
  const m = EMAIL_ADDR_RE.exec(fromHeader);
  const addr = (m?.[1] ?? m?.[2] ?? "").trim();
  const at = addr.lastIndexOf("@");
  if (at === -1) return false;
  return hostMatchesDomain(addr.slice(at + 1), expectedDomain);
}

/** Extract verification OTP codes (4-8 digits) from plain email text without URLs. */
export function extractVerificationCodes(text: string): string[] {
  const withoutUrls = text.replace(URL_RE, " ");
  const seen = new Set<string>();
  const out: string[] = [];

  for (const m of withoutUrls.matchAll(CUE_CODE_RE)) {
    const code = m[1];
    if (code && !seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }

  if (out.length === 0) {
    for (const m of withoutUrls.matchAll(STANDALONE_SIX_DIGIT_RE)) {
      const code = m[1];
      if (!code || seen.has(code)) continue;
      seen.add(code);
      out.push(code);
    }
  }

  return out.slice(0, 5);
}

/** Extract HTTPS verification links whose hostname matches `expectedDomain` (exact or subdomain). */
export function extractVerificationLinks(text: string, expectedDomain: string): string[] {
  const prioritized: string[] = [];
  const fallback: string[] = [];
  const seen = new Set<string>();

  for (const m of text.matchAll(URL_RE)) {
    const cleaned = m[0].replace(/[.,;:!?]+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(cleaned);
    } catch {
      continue;
    }
    if (parsed.protocol !== "https:") continue;
    if (!hostMatchesDomain(parsed.hostname, expectedDomain)) continue;
    if (EXCLUDED_LINK_RE.test(parsed.pathname + parsed.search)) continue;
    const href = parsed.toString();
    if (seen.has(href)) continue;
    seen.add(href);

    if (VERIFY_LINK_HINT_RE.test(parsed.pathname + parsed.search)) {
      prioritized.push(href);
    } else {
      fallback.push(href);
    }
  }

  return (prioritized.length > 0 ? prioritized : fallback).slice(0, 5);
}

export interface VerificationMessageInput {
  from: string;
  subject?: string | undefined;
  body: string;
  expectedDomain: string;
  receivedAt?: string | undefined;
}

export interface VerificationExtraction {
  matched: boolean;
  from: string;
  subject: string;
  receivedAt: string | null;
  codes: string[];
  links: string[];
}

/**
 * Extract OTP codes and same-domain HTTPS verification links from a single message,
 * discarding all surrounding untrusted body prose.
 */
export function extractVerificationFromMessage(
  input: VerificationMessageInput,
): VerificationExtraction {
  const subject = (input.subject ?? "").trim().slice(0, 200);
  const from = input.from.trim().slice(0, 200);
  const receivedAt = input.receivedAt ?? null;
  if (!matchesSenderDomain(from, input.expectedDomain)) {
    return { matched: false, from, subject, receivedAt, codes: [], links: [] };
  }

  const combined = `${subject}\n${input.body}`;
  const codes = extractVerificationCodes(combined);
  const links = extractVerificationLinks(input.body, input.expectedDomain);
  return {
    matched: codes.length > 0 || links.length > 0,
    from,
    subject,
    receivedAt,
    codes,
    links,
  };
}
