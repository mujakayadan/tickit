import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type BwSecretItem,
  extractBitwardenSecretField,
  fetchBitwardenItemInMemory,
  maskSecretsInText,
  parseBitwardenFieldSelector,
  readBlindEnvValues,
  resolveBitwardenSessionToken,
  validateBitwardenItemId,
} from "./lib/core/blind-secrets.ts";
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
  method: "GET" | "POST" | "PUT" | "DELETE",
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
  method: "GET" | "POST" | "PUT" | "DELETE",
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

export const APP_LOG_TYPES = ["build", "deploy", "run", "run_restarted"] as const;
export type AppLogType = (typeof APP_LOG_TYPES)[number];
export const MAX_APP_LOG_TAIL = 5_000;
export const MAX_APP_LOG_CHARS = 55_000;

export const APP_LOG_TYPE_INPUTS = [
  "build",
  "deploy",
  "run",
  "run_restarted",
  "BUILD",
  "DEPLOY",
  "RUN",
  "RUN_RESTARTED",
] as const;
export type AppLogTypeInput = (typeof APP_LOG_TYPE_INPUTS)[number];

/** Normalize a case-insensitive App Platform log phase name (`build`, `deploy`, `run`, `run_restarted`). */
export function normalizeAppLogType(raw: string): AppLogType {
  const normalized = raw.trim().toLowerCase();
  if ((APP_LOG_TYPES as readonly string[]).includes(normalized)) {
    return normalized as AppLogType;
  }
  throw new ToolError(
    `Invalid App Platform log type "${raw}". Allowed values: ${APP_LOG_TYPES.join(", ")} (case-insensitive).`,
  );
}

export async function fetchAppLogsText(
  appId: string,
  options: {
    component?: string;
    deploymentId?: string;
    type: string;
    tail: number;
  },
  ctx?: Pick<ToolContext, "tier" | "cfg">,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const normalizedType = normalizeAppLogType(options.type);
  const qs = new URLSearchParams({ type: normalizedType.toUpperCase() });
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
  const selected = lines.slice(-options.tail);
  const joined = selected.join("\n");
  if (joined.length <= MAX_APP_LOG_CHARS) return joined;

  // Trim oldest lines from the front so the newest crash/error lines at the bottom are preserved.
  const headerBudget = 160;
  const bodyBudget = MAX_APP_LOG_CHARS - headerBudget;
  const kept: string[] = [];
  let chars = 0;
  for (let i = selected.length - 1; i >= 0; i -= 1) {
    const line = selected[i] ?? "";
    const added = kept.length === 0 ? line.length : line.length + 1;
    if (chars + added > bodyBudget) {
      if (kept.length === 0) {
        kept.push(line.slice(-bodyBudget));
      }
      break;
    }
    kept.push(line);
    chars += added;
  }
  kept.reverse();
  const omitted = Math.max(0, selected.length - kept.length);
  const header = `[truncated ${omitted} earlier line(s) to fit ${MAX_APP_LOG_CHARS}-char MCP budget; narrow component or tail]`;
  return `${header}\n${kept.join("\n")}`;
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

export const APP_COMPONENT_KINDS = [
  "services",
  "workers",
  "jobs",
  "functions",
  "static_sites",
] as const;
export type AppComponentKind = (typeof APP_COMPONENT_KINDS)[number];

export const APP_SECRET_SCOPES = ["RUN_TIME", "BUILD_TIME", "RUN_AND_BUILD_TIME"] as const;
export type AppSecretScope = (typeof APP_SECRET_SCOPES)[number];

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export interface AppBitwardenMapping {
  envKey: string;
  itemId: string;
  field?: string | undefined;
}

export interface AppEnvFileSource {
  path: string;
  keys: readonly string[];
}

interface AppEnvEntry {
  key?: string;
  value?: string;
  scope?: string;
  type?: string;
  [k: string]: unknown;
}

interface AppComponentSpec {
  name?: string;
  envs?: AppEnvEntry[];
  [k: string]: unknown;
}

interface AppSpecPayload {
  name?: string;
  envs?: AppEnvEntry[];
  services?: AppComponentSpec[];
  workers?: AppComponentSpec[];
  jobs?: AppComponentSpec[];
  functions?: AppComponentSpec[];
  static_sites?: AppComponentSpec[];
  [k: string]: unknown;
}

interface AppEnvelope {
  id?: string;
  spec?: AppSpecPayload;
  pending_deployment?: { id?: string } | null;
  in_progress_deployment?: { id?: string } | null;
}

/** Builds the typed confirmation string for `digitalocean_app_secret_set`. */
export function appSecretConfirmFor(appId: string, target: string): string {
  return `secret:${appId}:${target}`;
}

function locateTargetEnvList(
  spec: AppSpecPayload,
  opts: {
    component?: string | undefined;
    componentKind?: AppComponentKind | undefined;
    appLevel?: boolean | undefined;
  },
): { label: string; envs: AppEnvEntry[] } {
  if (opts.appLevel) {
    if (!Array.isArray(spec.envs)) spec.envs = [];
    return { label: "app", envs: spec.envs };
  }
  const needle = opts.component ?? "";
  const kinds = opts.componentKind ? [opts.componentKind] : APP_COMPONENT_KINDS;
  const matches: Array<{ kind: AppComponentKind; comp: AppComponentSpec }> = [];
  const available: string[] = [];

  for (const kind of APP_COMPONENT_KINDS) {
    const list = spec[kind];
    if (!Array.isArray(list)) continue;
    for (const comp of list) {
      if (typeof comp?.name === "string" && comp.name) {
        available.push(`${kind}:${comp.name}`);
        if (kinds.includes(kind) && comp.name === needle) {
          matches.push({ kind, comp });
        }
      }
    }
  }

  if (matches.length === 0) {
    const listed = available.length > 0 ? available.join(", ") : "none";
    throw new ToolError(
      `Component "${needle}" was not found in App Platform spec (available components: ${listed}).`,
    );
  }
  if (matches.length > 1) {
    const kindsMatched = matches.map((m) => m.kind).join(", ");
    throw new ToolError(
      `Component name "${needle}" exists in multiple component groups (${kindsMatched}). Pass \`componentKind\` to disambiguate.`,
    );
  }
  const hit = matches[0];
  if (!hit) {
    throw new ToolError(`Component "${needle}" was not found in App Platform spec.`);
  }
  if (!Array.isArray(hit.comp.envs)) hit.comp.envs = [];
  return { label: `${hit.kind}:${needle}`, envs: hit.comp.envs };
}

export interface UpdateAppSecretsOptions {
  env?: NodeJS.ProcessEnv | undefined;
  allowedRoots?: string[] | undefined;
  fetchItem?: ((itemId: string, session: string) => Promise<BwSecretItem>) | undefined;
}

/**
 * Blindly injects `type: "SECRET"` environment variables into a DigitalOcean App Platform
 * component (or app-level `spec.envs`) from unlocked Bitwarden items and/or a local `.env` file,
 * preserving existing `EV[1:...]` ciphertexts and verifying server-side encryption on response.
 */
export async function updateAppComponentSecrets(
  input: {
    appId: string;
    component?: string | undefined;
    componentKind?: AppComponentKind | undefined;
    appLevel?: boolean | undefined;
    scope: AppSecretScope;
    bitwardenMappings?: readonly AppBitwardenMapping[] | undefined;
    envFile?: AppEnvFileSource | undefined;
    confirm: string;
  },
  ctx?: Pick<ToolContext, "tier" | "cfg">,
  options: UpdateAppSecretsOptions = {},
): Promise<{
  appId: string;
  appName: string | null;
  target: string;
  scope: AppSecretScope;
  keysUpdated: string[];
  createdKeys: string[];
  replacedKeys: string[];
  encryptedVerified: true;
  deploymentId: string | null;
  watchCommand: string;
}> {
  const hasComponent = Boolean(input.component?.trim());
  const isAppLevel = Boolean(input.appLevel);
  if (hasComponent === isAppLevel) {
    throw new ToolError(
      "Pass either `component` (to target one App Platform component) or `appLevel: true` (to target app-wide spec.envs), not both.",
    );
  }
  if (isAppLevel && input.componentKind) {
    throw new ToolError("Do not pass `componentKind` when `appLevel` is true.");
  }

  const targetKey = isAppLevel ? "app" : (input.component?.trim() ?? "");
  const expectedConfirm = appSecretConfirmFor(input.appId, targetKey);
  if (input.confirm !== expectedConfirm) {
    throw new ToolError(
      `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after explicit user approval.`,
    );
  }

  const bwList = input.bitwardenMappings ?? [];
  const envKeys = input.envFile?.keys ?? [];
  if (bwList.length === 0 && envKeys.length === 0) {
    throw new ToolError(
      "Provide at least one secret source via `bitwardenMappings` and/or `envFile` (`path` + `keys`).",
    );
  }

  const seenKeys = new Set<string>();
  const registerKey = (k: string) => {
    if (!ENV_KEY_RE.test(k)) {
      throw new ToolError(`Invalid environment variable key "${k}".`);
    }
    if (seenKeys.has(k)) {
      throw new ToolError(`Duplicate envKey "${k}" across secret mappings.`);
    }
    seenKeys.add(k);
  };
  for (const m of bwList) registerKey(m.envKey);
  for (const k of envKeys) registerKey(k);

  const env = options.env ?? process.env;
  const updates = new Map<string, string>();

  if (input.envFile) {
    const fromEnvFile = readBlindEnvValues(
      input.envFile.path,
      input.envFile.keys,
      options.allowedRoots,
      "digitalocean",
      env,
    );
    for (const [k, v] of fromEnvFile) {
      updates.set(k, v);
    }
  }

  if (bwList.length > 0) {
    const parsedMappings = bwList.map((m) => ({
      envKey: m.envKey,
      itemId: validateBitwardenItemId(m.itemId),
      field: parseBitwardenFieldSelector(m.field ?? "password", { allowTotp: true }),
    }));
    const session = resolveBitwardenSessionToken(env);
    const cache = new Map<string, BwSecretItem>();
    for (const m of parsedMappings) {
      let item = cache.get(m.itemId);
      if (!item) {
        item = options.fetchItem
          ? await options.fetchItem(m.itemId, session)
          : await fetchBitwardenItemInMemory(m.itemId, session, env);
        cache.set(m.itemId, item);
      }
      updates.set(m.envKey, extractBitwardenSecretField(item, m.itemId, m.field));
    }
  }

  const secretValues = [...updates.values()];
  try {
    const current = await doApi<{ app?: AppEnvelope }>(
      "GET",
      `/v2/apps/${input.appId}`,
      undefined,
      ctx,
      env,
    );
    if (!current.app?.spec || typeof current.app.spec !== "object") {
      throw new ToolError(`DigitalOcean App "${input.appId}" did not return a valid spec.`);
    }
    const nextSpec = structuredClone(current.app.spec);
    const { label, envs } = locateTargetEnvList(nextSpec, {
      component: input.component?.trim(),
      componentKind: input.componentKind,
      appLevel: isAppLevel,
    });

    const createdKeys: string[] = [];
    const replacedKeys: string[] = [];
    const existingIdxByKey = new Map<string, number>();
    for (let idx = 0; idx < envs.length; idx += 1) {
      const k = envs[idx]?.key;
      if (typeof k === "string" && !existingIdxByKey.has(k)) {
        existingIdxByKey.set(k, idx);
      }
    }
    for (const [envKey, secretVal] of updates) {
      const existingIdx = existingIdxByKey.get(envKey);
      const nextEntry: AppEnvEntry = {
        ...(existingIdx !== undefined ? envs[existingIdx] : {}),
        key: envKey,
        value: secretVal,
        scope: input.scope,
        type: "SECRET",
      };
      if (existingIdx !== undefined) {
        envs[existingIdx] = nextEntry;
        replacedKeys.push(envKey);
      } else {
        existingIdxByKey.set(envKey, envs.length);
        envs.push(nextEntry);
        createdKeys.push(envKey);
      }
    }

    const updated = await doApi<{ app?: AppEnvelope }>(
      "PUT",
      `/v2/apps/${input.appId}`,
      { spec: nextSpec },
      ctx,
      env,
    );
    if (!updated.app?.spec || typeof updated.app.spec !== "object") {
      throw new ToolError(
        `DigitalOcean App "${input.appId}" update response did not include an updated spec.`,
      );
    }

    const verifiedTarget = locateTargetEnvList(updated.app.spec, {
      component: input.component?.trim(),
      componentKind: input.componentKind,
      appLevel: isAppLevel,
    });
    const verifiedByKey = new Map<string, AppEnvEntry>();
    for (const entry of verifiedTarget.envs) {
      if (typeof entry?.key === "string") verifiedByKey.set(entry.key, entry);
    }
    for (const envKey of updates.keys()) {
      const entry = verifiedByKey.get(envKey);
      if (
        entry?.type !== "SECRET" ||
        typeof entry.value !== "string" ||
        !entry.value.startsWith("EV[")
      ) {
        throw new ToolError(
          `DigitalOcean App "${input.appId}" did not return an encrypted EV[...] secret envelope for "${envKey}".`,
        );
      }
    }

    const deploymentId =
      updated.app.pending_deployment?.id ?? updated.app.in_progress_deployment?.id ?? null;

    return {
      appId: input.appId,
      appName: typeof updated.app.spec.name === "string" ? updated.app.spec.name : null,
      target: label,
      scope: input.scope,
      keysUpdated: [...updates.keys()],
      createdKeys,
      replacedKeys,
      encryptedVerified: true,
      deploymentId: typeof deploymentId === "string" ? deploymentId : null,
      watchCommand: `ops do deploy-wait ${input.appId}`,
    };
  } catch (err) {
    if (err instanceof ToolError) {
      throw new ToolError(maskSecretsInText(err.message, secretValues));
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ToolError(maskSecretsInText(rawMsg, secretValues));
  }
}
