const TIMEOUT_MS = 20_000;
const USER_AGENT = "tickit/ops-research (https://github.com/mujakayadan/tickit)";

const CACHE_MAX_ENTRIES = 256;
const CACHE_HIT_TTL_MS = 10 * 60_000;
const CACHE_MISS_TTL_MS = 60_000;
const S2_HOST = "api.semanticscholar.org";
const S2_UNAUTH_MIN_INTERVAL_MS = 1_100;
const S2_DEFAULT_COOLDOWN_SECONDS = 30;
const S2_SHORT_RETRY_MAX_SECONDS = 3;
const S2_SHORT_RETRY_FALLBACK_MS = 1_200;

export interface SourceErrorOptions {
  status?: number;
  rateLimited?: boolean;
  retryAfterSeconds?: number;
  cooldown?: boolean;
  authenticated?: boolean;
}

export class SourceError extends Error {
  readonly status?: number;
  readonly rateLimited: boolean;
  readonly retryAfterSeconds?: number;
  readonly cooldown: boolean;
  readonly authenticated?: boolean;

  constructor(message: string, options?: SourceErrorOptions) {
    super(message);
    this.name = "SourceError";
    if (options?.status !== undefined) this.status = options.status;
    this.rateLimited = options?.rateLimited ?? options?.status === 429;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
    this.cooldown = options?.cooldown ?? false;
    if (options?.authenticated !== undefined) {
      this.authenticated = options.authenticated;
    }
  }
}

/** Parse RFC 9110 `Retry-After` header (delay-seconds or HTTP-date) into whole seconds. */
export function parseRetryAfter(
  header: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  const trimmed = header?.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Math.ceil(Number(trimmed));
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.max(0, Math.ceil((dateMs - nowMs) / 1000));
}

export interface ResearchClient {
  json<T>(url: string, headers?: Record<string, string>): Promise<T | undefined>;
  text(url: string): Promise<string | undefined>;
}

export interface LiveClientOptions {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minUnauthScholarIntervalMs?: number;
  defaultCooldownSeconds?: number;
  shortRetryFallbackMs?: number;
}

interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

const responseCache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();
const hostCooldowns = new Map<string, number>();
let scholarNextSlotMs = 0;
let scholarChain: Promise<void> = Promise.resolve();
let lastFetchRef: typeof fetch | undefined;

export function resetResearchClientState(): void {
  responseCache.clear();
  inFlight.clear();
  hostCooldowns.clear();
  scholarNextSlotMs = 0;
  scholarChain = Promise.resolve();
  lastFetchRef = globalThis.fetch;
}

function syncFetchIdentity(): void {
  if (lastFetchRef !== undefined && lastFetchRef !== globalThis.fetch) {
    resetResearchClientState();
  }
  lastFetchRef = globalThis.fetch;
}

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mailto(): string | undefined {
  const value = process.env.OPENALEX_MAILTO?.trim();
  return value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : undefined;
}

export function hasScholarApiKey(): boolean {
  return Boolean(process.env.SEMANTIC_SCHOLAR_API_KEY?.trim());
}

/** Optional higher Semantic Scholar quota. The key is never returned or logged. */
export function scholarHeaders(): Record<string, string> {
  const key = process.env.SEMANTIC_SCHOLAR_API_KEY?.trim();
  return key ? { "x-api-key": key } : {};
}

export function openAlexUrl(url: string): string {
  const email = mailto();
  if (!email) return url;
  const parsed = new URL(url);
  parsed.searchParams.set("mailto", email);
  return parsed.toString();
}

function getCached<T>(key: string, nowMs: number): { hit: true; value: T } | { hit: false } {
  const entry = responseCache.get(key);
  if (!entry) return { hit: false };
  if (entry.expiresAt <= nowMs) {
    responseCache.delete(key);
    return { hit: false };
  }
  responseCache.delete(key);
  responseCache.set(key, entry);
  return { hit: true, value: entry.value as T };
}

function setCached(key: string, value: unknown, ttlMs: number, nowMs: number): void {
  if (ttlMs <= 0) return;
  if (responseCache.has(key)) {
    responseCache.delete(key);
  } else if (responseCache.size >= CACHE_MAX_ENTRIES) {
    const oldest = responseCache.keys().next().value;
    if (oldest !== undefined) responseCache.delete(oldest);
  }
  responseCache.set(key, { value, expiresAt: nowMs + ttlMs });
}

function rateLimitHint(host: string, authenticated: boolean | undefined): string {
  return host.includes("semanticscholar") && !authenticated
    ? " Set SEMANTIC_SCHOLAR_API_KEY for a higher quota."
    : "";
}

function checkHostCooldown(host: string, authenticated: boolean | undefined, nowMs: number): void {
  const untilMs = hostCooldowns.get(host);
  if (untilMs === undefined) return;
  if (untilMs <= nowMs) {
    hostCooldowns.delete(host);
    return;
  }
  const retryAfterSeconds = Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
  const hint = rateLimitHint(host, authenticated);
  throw new SourceError(
    `${host} rate-limit cooldown active (retryAfterSeconds: ${retryAfterSeconds}).${hint}`,
    {
      status: 429,
      rateLimited: true,
      retryAfterSeconds,
      cooldown: true,
      ...(authenticated !== undefined ? { authenticated } : {}),
    },
  );
}

async function paceUnauthScholar(
  host: string,
  authenticated: boolean | undefined,
  minIntervalMs: number,
  now: () => number,
  sleep: (ms: number) => Promise<void>,
): Promise<void> {
  if (host !== S2_HOST || authenticated || minIntervalMs <= 0) return;
  const ticket = scholarChain.then(async () => {
    const waitMs = scholarNextSlotMs - now();
    if (waitMs > 0) await sleep(waitMs);
    scholarNextSlotMs = now() + minIntervalMs;
  });
  scholarChain = ticket.catch(() => {});
  await ticket;
}

async function fetchOnce(
  url: string,
  headers: Record<string, string> | undefined,
  opts: Required<LiveClientOptions>,
  allowShortRetry: boolean,
): Promise<Response | undefined> {
  const host = new URL(url).host;
  const isScholar = host.includes("semanticscholar");
  const authenticated = isScholar ? Boolean(headers?.["x-api-key"]) : undefined;

  checkHostCooldown(host, authenticated, opts.now());
  await paceUnauthScholar(
    host,
    authenticated,
    opts.minUnauthScholarIntervalMs,
    opts.now,
    opts.sleep,
  );
  checkHostCooldown(host, authenticated, opts.now());

  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/json", ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err: Error) => {
    throw new SourceError(`${host} unreachable: ${err.message}`, {
      ...(authenticated !== undefined ? { authenticated } : {}),
    });
  });

  if (res.status === 404) return undefined;
  if (res.status === 429) {
    const nowMs = opts.now();
    const headerSeconds = parseRetryAfter(res.headers.get("retry-after"), nowMs);
    if (
      allowShortRetry &&
      isScholar &&
      !authenticated &&
      (headerSeconds === undefined || headerSeconds <= S2_SHORT_RETRY_MAX_SECONDS)
    ) {
      const waitMs =
        headerSeconds !== undefined && headerSeconds > 0
          ? headerSeconds * 1000
          : opts.shortRetryFallbackMs;
      await opts.sleep(waitMs);
      return fetchOnce(url, headers, opts, false);
    }
    const retryAfterSeconds =
      headerSeconds ?? (isScholar && !authenticated ? opts.defaultCooldownSeconds : undefined);
    if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
      hostCooldowns.set(host, opts.now() + retryAfterSeconds * 1000);
    }
    const retryNote =
      retryAfterSeconds !== undefined ? ` (retryAfterSeconds: ${retryAfterSeconds})` : "";
    const hint = rateLimitHint(host, authenticated);
    throw new SourceError(`${host} rate-limited${retryNote}.${hint}`, {
      status: 429,
      rateLimited: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      ...(authenticated !== undefined ? { authenticated } : {}),
    });
  }
  if (!res.ok) {
    throw new SourceError(`${host} returned ${res.status}`, {
      status: res.status,
      ...(authenticated !== undefined ? { authenticated } : {}),
    });
  }
  return res;
}

async function cachedRead<T>(
  cacheKey: string,
  loader: () => Promise<T | undefined>,
  now: () => number,
): Promise<T | undefined> {
  syncFetchIdentity();
  const cached = getCached<T | undefined>(cacheKey, now());
  if (cached.hit) return cached.value;

  const existing = inFlight.get(cacheKey);
  if (existing) return (await existing) as T | undefined;

  const promise = (async () => {
    try {
      const value = await loader();
      const ttlMs = value === undefined ? CACHE_MISS_TTL_MS : CACHE_HIT_TTL_MS;
      setCached(cacheKey, value, ttlMs, now());
      return value;
    } finally {
      inFlight.delete(cacheKey);
    }
  })();
  inFlight.set(cacheKey, promise);
  return promise;
}

export function liveClient(options?: LiveClientOptions): ResearchClient {
  const opts: Required<LiveClientOptions> = {
    now: options?.now ?? Date.now,
    sleep: options?.sleep ?? defaultSleep,
    minUnauthScholarIntervalMs: options?.minUnauthScholarIntervalMs ?? S2_UNAUTH_MIN_INTERVAL_MS,
    defaultCooldownSeconds: options?.defaultCooldownSeconds ?? S2_DEFAULT_COOLDOWN_SECONDS,
    shortRetryFallbackMs: options?.shortRetryFallbackMs ?? S2_SHORT_RETRY_FALLBACK_MS,
  };
  return {
    async json<T>(url: string, headers?: Record<string, string>): Promise<T | undefined> {
      const authMode = headers?.["x-api-key"] ? "auth" : "anon";
      return cachedRead<T>(
        `json:${authMode}:${url}`,
        async () => {
          const res = await fetchOnce(url, headers, opts, true);
          if (!res) return undefined;
          return (await res.json()) as T;
        },
        opts.now,
      );
    },
    async text(url: string): Promise<string | undefined> {
      return cachedRead<string>(
        `text:anon:${url}`,
        async () => {
          const res = await fetchOnce(url, { accept: "application/atom+xml" }, opts, true);
          if (!res) return undefined;
          return res.text();
        },
        opts.now,
      );
    },
  };
}
