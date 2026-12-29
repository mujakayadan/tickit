const TIMEOUT_MS = 20_000;
const USER_AGENT = "tickit/ops-research (https://github.com/mujakayadan/tickit)";

export interface SourceErrorOptions {
  status?: number;
  rateLimited?: boolean;
  retryAfterSeconds?: number;
}

export class SourceError extends Error {
  readonly status?: number;
  readonly rateLimited: boolean;
  readonly retryAfterSeconds?: number;

  constructor(message: string, options?: SourceErrorOptions) {
    super(message);
    this.name = "SourceError";
    if (options?.status !== undefined) this.status = options.status;
    this.rateLimited = options?.rateLimited ?? options?.status === 429;
    if (options?.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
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

function mailto(): string | undefined {
  const value = process.env.OPENALEX_MAILTO?.trim();
  return value && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : undefined;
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

async function read(url: string, headers?: Record<string, string>): Promise<Response | undefined> {
  const host = new URL(url).host;
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/json", ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }).catch((err: Error) => {
    throw new SourceError(`${host} unreachable: ${err.message}`);
  });
  if (res.status === 404) return undefined;
  if (res.status === 429) {
    const retryAfterSeconds = parseRetryAfter(res.headers.get("retry-after"));
    const retryNote =
      retryAfterSeconds !== undefined ? ` (retryAfterSeconds: ${retryAfterSeconds})` : "";
    const hint = host.includes("semanticscholar")
      ? " Set SEMANTIC_SCHOLAR_API_KEY for a higher quota."
      : "";
    throw new SourceError(`${host} rate-limited${retryNote}.${hint}`, {
      status: 429,
      rateLimited: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    });
  }
  if (!res.ok) throw new SourceError(`${host} returned ${res.status}`, { status: res.status });
  return res;
}

export function liveClient(): ResearchClient {
  return {
    async json<T>(url: string, headers?: Record<string, string>): Promise<T | undefined> {
      const res = await read(url, headers);
      if (!res) return undefined;
      return (await res.json()) as T;
    },
    async text(url: string): Promise<string | undefined> {
      const res = await read(url, { accept: "application/atom+xml" });
      if (!res) return undefined;
      return res.text();
    },
  };
}
