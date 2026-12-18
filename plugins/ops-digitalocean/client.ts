import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { tierCredentials } from "./lib/core/config.ts";
import { redact } from "./lib/core/redact.ts";
import { pick, ToolError } from "./lib/core/schema-helpers.ts";
import type { JsonObject, ToolContext } from "./lib/core/types.ts";

const DO_API_ORIGIN = "https://api.digitalocean.com";
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAGES = 10;

export interface Droplet {
  id: number;
  name: string;
  status: string;
  region?: { slug?: string };
  size_slug?: string;
  size?: {
    slug?: string;
    price_hourly?: number;
    vcpus?: number;
    memory?: number;
    disk?: number;
    gpu_info?: JsonObject;
  };
  vcpus?: number;
  memory?: number;
  disk?: number;
  networks?: { v4?: { type: string; ip_address: string }[] };
  tags?: string[];
  created_at?: string;
}

export interface App {
  id: string;
  spec?: { name?: string };
  live_url?: string;
  region?: { slug?: string };
  active_deployment?: JsonObject;
  in_progress_deployment?: JsonObject;
  updated_at?: string;
}

export interface Deployment extends JsonObject {
  progress?: JsonObject;
}

export interface KubernetesCluster extends JsonObject {
  status?: { state?: string };
  node_pools?: JsonObject[];
}

export interface DropletSize {
  slug: string;
  available?: boolean;
  regions?: string[];
  vcpus?: number;
  memory?: number;
  disk?: number;
  price_hourly?: number;
  price_monthly?: number;
  description?: string;
  gpu_info?: JsonObject;
}

export interface RegionInfo {
  slug: string;
  name?: string;
  available?: boolean;
  features?: string[];
  sizes?: string[];
}

export interface ImageInfo {
  id: number;
  slug?: string | null;
  name?: string;
  distribution?: string;
  regions?: string[];
  status?: string;
  type?: string;
}

export interface SshKeyInfo {
  id: number;
  name?: string;
  fingerprint?: string;
}

function opsHome(env: NodeJS.ProcessEnv): string {
  return env.OPS_HOME?.trim() || join(homedir(), ".ops");
}

function unquoteScalar(raw: string): string {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1).trim();
  }
  return s;
}

/**
 * Extracts the active DigitalOcean token from doctl's config.yaml without external YAML deps.
 * Prefers `auth-contexts[<context>]`, falling back to top-level `access-token`.
 */
export function parseDoctlToken(yamlText: string): string | null {
  let activeContext = "default";
  let topAccessToken = "";
  const authContexts: Record<string, string> = {};
  let section: "root" | "auth-contexts" | "other" = "root";

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent === 0) {
      const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(trimmed);
      if (!m) {
        section = "other";
        continue;
      }
      const key = m[1] ?? "";
      const val = unquoteScalar(m[2] ?? "");
      if (key === "auth-contexts") {
        section = "auth-contexts";
        continue;
      }
      section = "root";
      if (key === "context" && val) activeContext = val;
      if (key === "access-token" && val && val !== "null" && val !== "~") {
        topAccessToken = val;
      }
      continue;
    }

    if (section === "auth-contexts") {
      const m = /^([A-Za-z0-9_.-]+):\s*(.+)$/.exec(trimmed);
      if (m?.[1] && m[2]) {
        const val = unquoteScalar(m[2]);
        if (val && val !== "null" && val !== "~") {
          authContexts[m[1]] = val;
        }
      }
    }
  }

  return authContexts[activeContext] || topAccessToken || null;
}

export function doctlConfigPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const paths: string[] = [];
  if (env.DOCTL_CONFIG?.trim()) paths.push(env.DOCTL_CONFIG.trim());
  const home = env.USERPROFILE?.trim() || env.HOME?.trim() || homedir();
  if (env.APPDATA?.trim()) {
    paths.push(join(env.APPDATA.trim(), "doctl", "config.yaml"));
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  paths.push(join(xdg, "doctl", "config.yaml"));
  return [...new Set(paths)];
}

export function resolveToken(
  ctx?: Pick<ToolContext, "tier" | "cfg">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const tierEnv = ctx ? tierCredentials("digitalocean", ctx.tier, ctx.cfg).env : {};
  for (const source of [tierEnv, env]) {
    const direct = source.DIGITALOCEAN_ACCESS_TOKEN?.trim() || source.DO_API_TOKEN?.trim();
    if (direct) return direct;
  }

  const tokenFile = join(opsHome(env), "digitalocean.token");
  if (existsSync(tokenFile)) {
    const fileToken = readFileSync(tokenFile, "utf8").trim();
    if (fileToken) return fileToken;
  }

  for (const cfgPath of doctlConfigPaths(env)) {
    if (!existsSync(cfgPath)) continue;
    const token = parseDoctlToken(readFileSync(cfgPath, "utf8"));
    if (token) return token;
  }

  throw new ToolError(
    "DigitalOcean access token not found. Set DIGITALOCEAN_ACCESS_TOKEN, save ~/.ops/digitalocean.token, or run `doctl auth init`.",
  );
}

function safeErrorText(raw: string, token: string): string {
  const masked = token ? raw.split(token).join("[REDACTED]") : raw;
  return redact(masked);
}

function authSuffix(status: number): string {
  return status === 401 || status === 403
    ? ". Refresh DIGITALOCEAN_ACCESS_TOKEN, ~/.ops/digitalocean.token, or `doctl auth init`."
    : "";
}

/**
 * Calls DigitalOcean REST API v2 with strict TLS and origin validation.
 * Using Node `fetch` honors `NODE_EXTRA_CA_CERTS` under sandbox proxies where Go `doctl.exe` ignores `SSL_CERT_FILE`.
 */
export async function doApi<T>(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: unknown,
  ctx?: Pick<ToolContext, "tier" | "cfg">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  if (!path.startsWith("/v2/")) {
    throw new ToolError(`Refusing non-v2 DigitalOcean API path: ${path}`);
  }
  const token = resolveToken(ctx, env);
  const url = `${DO_API_ORIGIN}${path}`;
  return fetchDoUrl<T>(url, method, token, body);
}

async function fetchDoUrl<T>(
  url: string,
  method: "GET" | "POST" | "DELETE",
  token: string,
  body?: unknown,
): Promise<T> {
  const parsed = new URL(url);
  if (parsed.origin !== DO_API_ORIGIN) {
    throw new ToolError(`Refusing off-origin DigitalOcean API URL: ${parsed.origin}`);
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let res: Response;
  try {
    res = await fetch(parsed.toString(), {
      method,
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch (err) {
    const detail = safeErrorText((err as Error).message, token);
    throw new ToolError(`DigitalOcean API request failed: ${detail}`);
  }

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  let json: unknown;
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      if (!res.ok) {
        throw new ToolError(
          `DigitalOcean API ${res.status}: ${safeErrorText(text.slice(0, 400), token)}${authSuffix(res.status)}`,
        );
      }
      throw new ToolError("DigitalOcean API returned non-JSON response.");
    }
  }

  if (!res.ok) {
    const errObj = (typeof json === "object" && json !== null ? json : {}) as {
      id?: string;
      message?: string;
    };
    const msg = errObj.message?.trim() || text.trim() || res.statusText || "request failed";
    const code = errObj.id?.trim() ? ` (${errObj.id.trim()})` : "";
    throw new ToolError(
      `DigitalOcean API ${res.status}${code}: ${safeErrorText(msg, token)}${authSuffix(res.status)}`,
    );
  }

  return (json ?? {}) as T;
}

interface PaginatedBody<T> {
  links?: { pages?: { next?: string } };
  [key: string]: T[] | { pages?: { next?: string } } | undefined;
}

export async function doPaginate<T>(
  path: string,
  listKey: string,
  ctx?: Pick<ToolContext, "tier" | "cfg">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T[]> {
  if (!path.startsWith("/v2/")) {
    throw new ToolError(`Refusing non-v2 DigitalOcean API path: ${path}`);
  }
  const token = resolveToken(ctx, env);
  const items: T[] = [];
  let nextUrl: string | undefined = `${DO_API_ORIGIN}${path}`;

  for (let page = 0; page < MAX_PAGES && nextUrl; page++) {
    const data: PaginatedBody<T> = await fetchDoUrl<PaginatedBody<T>>(nextUrl, "GET", token);
    const pageItems = data[listKey];
    if (Array.isArray(pageItems)) {
      items.push(...pageItems);
    }
    const candidate: string | undefined = data.links?.pages?.next;
    nextUrl =
      typeof candidate === "string" && candidate.startsWith(`${DO_API_ORIGIN}/v2/`)
        ? candidate
        : undefined;
  }

  return items;
}

export async function fetchAppLogsText(
  appId: string,
  options: {
    component?: string;
    deploymentId?: string;
    type: "build" | "deploy" | "run";
    tail: number;
  },
  ctx?: Pick<ToolContext, "tier" | "cfg">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const qs = new URLSearchParams({ type: options.type.toUpperCase() });
  const deploySeg = options.deploymentId
    ? `/deployments/${encodeURIComponent(options.deploymentId)}`
    : "";
  const basePath = options.component
    ? `/v2/apps/${appId}${deploySeg}/components/${encodeURIComponent(options.component)}/logs`
    : `/v2/apps/${appId}${deploySeg}/logs`;
  const resp = await doApi<{
    url?: string;
    historic_urls?: string[];
    live_url?: string;
  }>("GET", `${basePath}?${qs.toString()}`, undefined, ctx, env);

  const logUrl = resp.historic_urls?.[0] ?? resp.url;
  if (!logUrl) {
    return resp.live_url
      ? `No historic log archive is ready yet (live stream URL available: ${resp.live_url}).`
      : "No logs returned for this app/component.";
  }

  const parsed = new URL(logUrl);
  if (parsed.protocol !== "https:") {
    throw new ToolError(`Refusing insecure DigitalOcean log URL protocol: ${parsed.protocol}`);
  }
  // Pre-signed Spaces/log archive URLs do not take DigitalOcean Bearer tokens.
  const logRes = await fetch(parsed.toString(), {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!logRes.ok) {
    throw new ToolError(`Failed to download DigitalOcean app logs (HTTP ${logRes.status}).`);
  }
  const text = await logRes.text();
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(-options.tail).join("\n");
}

export function compactDroplet(d: Droplet) {
  return {
    id: d.id,
    name: d.name,
    status: d.status,
    region: d.region?.slug,
    size: d.size_slug ?? d.size?.slug,
    publicIp: d.networks?.v4?.find((n) => n.type === "public")?.ip_address,
    tags: d.tags,
    created: d.created_at,
    ...(d.size?.gpu_info ? { gpuInfo: d.size.gpu_info } : {}),
  };
}

export function compactApp(a: App) {
  return {
    id: a.id,
    name: a.spec?.name,
    liveUrl: a.live_url,
    region: a.region?.slug,
    activeDeployment:
      a.active_deployment && pick(a.active_deployment, ["id", "phase", "cause", "updated_at"]),
    inProgressDeployment:
      a.in_progress_deployment && pick(a.in_progress_deployment, ["id", "phase", "cause"]),
    updated: a.updated_at,
  };
}

export async function listAllDroplets(
  options: { type?: "all" | "droplets" | "gpus"; tag?: string },
  ctx?: Pick<ToolContext, "tier" | "cfg">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ReturnType<typeof compactDroplet>[]> {
  const mode = options.type ?? "all";
  const makePath = (gpuOnly: boolean): string => {
    const qs = new URLSearchParams({ per_page: "100" });
    if (gpuOnly) qs.set("type", "gpus");
    if (options.tag) qs.set("tag_name", options.tag);
    return `/v2/droplets?${qs.toString()}`;
  };

  if (mode === "droplets") {
    return (await doPaginate<Droplet>(makePath(false), "droplets", ctx, env)).map(compactDroplet);
  }
  if (mode === "gpus") {
    return (await doPaginate<Droplet>(makePath(true), "droplets", ctx, env)).map(compactDroplet);
  }

  // DigitalOcean omits GPU droplets from `/v2/droplets` unless `?type=gpus` is also queried.
  const [regular, gpu] = await Promise.all([
    doPaginate<Droplet>(makePath(false), "droplets", ctx, env),
    doPaginate<Droplet>(makePath(true), "droplets", ctx, env),
  ]);
  const byId = new Map<number, Droplet>();
  for (const d of [...regular, ...gpu]) {
    byId.set(d.id, d);
  }
  return [...byId.values()].map(compactDroplet);
}
