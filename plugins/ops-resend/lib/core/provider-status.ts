// GENERATED from packages/core/provider-status.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
/**
 * Lazy on-failure provider status enrichment using public Statuspage v2 JSON summaries.
 * Runs only after a transient/5xx provider error, with a short timeout and 60s TTL cache.
 */

export interface StatusPageEndpoint {
  displayName: string;
  summaryUrl: string;
  pageUrl: string;
}

export const PROVIDER_STATUS_PAGES: Readonly<Record<string, StatusPageEndpoint>> = {
  github: {
    displayName: "GitHub",
    summaryUrl: "https://www.githubstatus.com/api/v2/summary.json",
    pageUrl: "https://www.githubstatus.com",
  },
  vercel: {
    displayName: "Vercel",
    summaryUrl: "https://www.vercel-status.com/api/v2/summary.json",
    pageUrl: "https://www.vercel-status.com",
  },
  digitalocean: {
    displayName: "DigitalOcean",
    summaryUrl: "https://status.digitalocean.com/api/v2/summary.json",
    pageUrl: "https://status.digitalocean.com",
  },
};

export const STATUS_CACHE_TTL_MS = 60_000;
export const STATUS_FETCH_TIMEOUT_MS = 2_000;

const TRANSIENT_ERROR_RE =
  /\b(?:500|502|503|504|internal server error|bad gateway|service unavailable|gateway timeout|econnreset|etimedout|eai_again|socket hang up|fetch failed)\b|GraphQL:\s*Something went wrong/i;

interface CacheEntry {
  at: number;
  note: string | null;
}

const statusCache = new Map<string, CacheEntry>();

export function clearProviderStatusCache(): void {
  statusCache.clear();
}

export function isTransientProviderError(message: string): boolean {
  return TRANSIENT_ERROR_RE.test(message);
}

interface StatuspageSummary {
  status?: { indicator?: unknown; description?: unknown };
  incidents?: Array<{ name?: unknown; status?: unknown; impact?: unknown }>;
  components?: Array<{ name?: unknown; status?: unknown }>;
}

function formatIncidentNote(endpoint: StatusPageEndpoint, body: StatuspageSummary): string | null {
  const indicator = typeof body.status?.indicator === "string" ? body.status.indicator : "none";
  const description =
    typeof body.status?.description === "string" ? body.status.description.trim() : "";

  const activeIncidents = (Array.isArray(body.incidents) ? body.incidents : [])
    .filter((inc) => typeof inc?.status === "string" && inc.status !== "resolved")
    .map((inc) => (typeof inc?.name === "string" ? inc.name.trim() : ""))
    .filter(Boolean)
    .slice(0, 3);

  const degradedComponents = (Array.isArray(body.components) ? body.components : [])
    .filter(
      (c) =>
        typeof c?.status === "string" &&
        c.status !== "operational" &&
        typeof c?.name === "string" &&
        c.name.trim().length > 0,
    )
    .map((c) => `${String(c.name).trim()} (${String(c.status)})`)
    .slice(0, 4);

  if (indicator === "none" && activeIncidents.length === 0 && degradedComponents.length === 0) {
    return null;
  }

  const detailParts: string[] = [];
  if (activeIncidents.length > 0) detailParts.push(activeIncidents.join("; "));
  else if (degradedComponents.length > 0) detailParts.push(degradedComponents.join(", "));
  else if (description) detailParts.push(description);

  const detail = detailParts.length > 0 ? ` — ${detailParts.join("; ")}` : "";
  return `Upstream provider incident active (${endpoint.displayName}: ${indicator}${detail}; ${endpoint.pageUrl}). Retry later; do not file a tickit bug.`;
}

export interface ProviderStatusCheckOptions {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  bypassCache?: boolean;
}

/** Query the provider's public Statuspage summary (cached 60s, fail-silent on network errors). */
export async function checkProviderIncident(
  providerId: string,
  options: ProviderStatusCheckOptions = {},
): Promise<string | null> {
  const endpoint = PROVIDER_STATUS_PAGES[providerId];
  if (!endpoint) return null;

  // Keep unit tests offline and deterministic unless a mock fetchImpl is explicitly supplied.
  if (
    !options.fetchImpl &&
    (process.env.VITEST === "true" || process.env.OPS_DISABLE_STATUS_CHECK === "1")
  ) {
    return null;
  }

  const now = (options.nowMs ?? Date.now)();
  const ttlMs = options.ttlMs ?? STATUS_CACHE_TTL_MS;
  if (!options.bypassCache) {
    const cached = statusCache.get(providerId);
    if (cached && now - cached.at < ttlMs) {
      return cached.note;
    }
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? STATUS_FETCH_TIMEOUT_MS;
  try {
    const res = await fetchFn(endpoint.summaryUrl, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as StatuspageSummary;
    const note = formatIncidentNote(endpoint, body);
    statusCache.set(providerId, { at: now, note });
    return note;
  } catch {
    return null;
  }
}

/** Append an upstream incident notice to transient provider errors when an outage is active. */
export async function enrichTransientError(
  providerId: string,
  message: string,
  options: ProviderStatusCheckOptions = {},
): Promise<string> {
  if (!isTransientProviderError(message)) return message;
  const incident = await checkProviderIncident(providerId, options);
  return incident ? `${message}\n\n${incident}` : message;
}
