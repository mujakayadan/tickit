import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  assertBlindEnvFilePath,
  createBitwardenLoginInMemory,
  maskSecretsInText,
  resolveBitwardenSessionToken,
  resolveBwBinary,
  writeBlindEnvUpdates,
} from "./lib/core/blind-secrets.ts";
import { opsHome } from "./lib/core/config.ts";
import { redact } from "./lib/core/redact.ts";
import { pick, ToolError } from "./lib/core/schema-helpers.ts";
import type { JsonObject, ToolContext } from "./lib/core/types.ts";

export const RESEND_REGIONS = ["us-east-1", "eu-west-1", "sa-east-1", "ap-northeast-1"] as const;
export type ResendRegion = (typeof RESEND_REGIONS)[number];

export const RESEND_KEY_PERMISSIONS = ["sending_access", "full_access"] as const;
export type ResendKeyPermission = (typeof RESEND_KEY_PERMISSIONS)[number];

const RESEND_API_BASE = "https://api.resend.com";
const REQUEST_TIMEOUT_MS = 20_000;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const ENV_ASSIGN_RE = /^\s*(?:export\s+)?RESEND_API_KEY\s*=\s*(.+?)\s*$/;

export interface ResendAuthResolution {
  token: string | null;
  source: "env" | "ops-resend-env" | "ops-resend-token" | "missing";
  path?: string | undefined;
}

export interface ResendClientDeps {
  env?: NodeJS.ProcessEnv | undefined;
  fetchImpl?: typeof fetch | undefined;
  saveToBitwarden?:
    | ((
        item: {
          name: string;
          password: string;
          username?: string | undefined;
          uris?: string[] | undefined;
          folderId?: string | undefined;
          organizationId?: string | undefined;
        },
        session: string,
      ) => Promise<{
        id: string;
        name: string;
        folderId: string | null;
        organizationId: string | null;
      }>)
    | undefined;
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function readKeyFromEnvFile(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const match = ENV_ASSIGN_RE.exec(line);
      if (match?.[1]) {
        const val = unquoteEnvValue(match[1]);
        if (val) return val;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function readKeyFromTokenFile(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const val = readFileSync(filePath, "utf8").trim();
    return val || null;
  } catch {
    return null;
  }
}

export function resolveResendAuth(
  env: NodeJS.ProcessEnv = process.env,
  credEnv?: Record<string, string>,
): ResendAuthResolution {
  const direct = (credEnv?.RESEND_API_KEY ?? env.RESEND_API_KEY ?? "").trim();
  if (direct) return { token: direct, source: "env" };

  const home = env.OPS_HOME?.trim() || opsHome();
  const envFile = join(home, "resend.env");
  const fromEnvFile = readKeyFromEnvFile(envFile);
  if (fromEnvFile) return { token: fromEnvFile, source: "ops-resend-env", path: envFile };

  const tokenFile = join(home, "resend.token");
  const fromTokenFile = readKeyFromTokenFile(tokenFile);
  if (fromTokenFile) return { token: fromTokenFile, source: "ops-resend-token", path: tokenFile };

  return { token: null, source: "missing" };
}

export function assertValidResendDomain(raw: string): string {
  const normalized = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized.length > 253 || !DOMAIN_RE.test(normalized)) {
    throw new ToolError(
      `name must be a valid domain name (for example, "mail.example.com"), got "${raw}".`,
    );
  }
  return normalized;
}

export function resendKeyConfirmFor(name: string): string {
  return `resend-key:${name.trim()}`;
}

async function resendRequest<T>(
  method: "GET" | "POST",
  path: string,
  token: string,
  body?: Record<string, unknown>,
  deps: ResendClientDeps = {},
): Promise<T> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(`${RESEND_API_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ToolError(`Resend API request failed: ${maskSecretsInText(redact(msg), [token])}`);
  }

  const rawText = await res.text();
  if (!res.ok) {
    const safeBody = maskSecretsInText(redact(rawText.slice(0, 400).trim()), [token]);
    throw new ToolError(
      `Resend API ${method} ${path} returned HTTP ${res.status}: ${safeBody || res.statusText}`,
    );
  }

  if (!rawText.trim()) return {} as T;
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new ToolError(`Resend API ${method} ${path} returned invalid JSON.`);
  }
}

function requireToken(ctx?: ToolContext, env?: NodeJS.ProcessEnv): string {
  const credEnv =
    ctx?.tier === "read" ? ctx.provider.credentials.read.env : ctx?.provider.credentials.write.env;
  const auth = resolveResendAuth(env ?? process.env, credEnv);
  if (!auth.token) {
    throw new ToolError(
      "RESEND_API_KEY is not configured. Inject it blindly into ~/.ops/resend.env via bitwarden_inject_env (or set RESEND_API_KEY in your environment), then retry.",
    );
  }
  return auth.token;
}

interface RawResendRecord extends JsonObject {
  record?: string;
  name?: string;
  type?: string;
  ttl?: string | number;
  status?: string;
  value?: string;
  priority?: number;
}

interface RawResendDomain extends JsonObject {
  id?: string;
  name?: string;
  status?: string;
  region?: string;
  created_at?: string;
  records?: RawResendRecord[];
}

function compactDomain(d: RawResendDomain, includeRecords = false) {
  return {
    ...pick(d, ["id", "name", "status", "region", "created_at"]),
    ...(includeRecords && Array.isArray(d.records)
      ? {
          records: d.records.map((r) =>
            pick(r, ["record", "name", "type", "value", "ttl", "priority", "status"]),
          ),
        }
      : {}),
  };
}

export async function resendStatus(ctx?: ToolContext, deps: ResendClientDeps = {}) {
  const env = deps.env ?? process.env;
  const credEnv = ctx?.provider.credentials.read.env;
  const auth = resolveResendAuth(env, credEnv);
  if (!auth.token) {
    return {
      ready: false,
      source: auth.source,
      apiBase: RESEND_API_BASE,
      hint: "Store RESEND_API_KEY in ~/.ops/resend.env (mode 0600, via bitwarden_inject_env) or set RESEND_API_KEY in the environment.",
    };
  }
  try {
    const res = await resendRequest<{ data?: RawResendDomain[] }>(
      "GET",
      "/domains",
      auth.token,
      undefined,
      deps,
    );
    return {
      ready: true,
      source: auth.source,
      apiBase: RESEND_API_BASE,
      domainCount: Array.isArray(res.data) ? res.data.length : 0,
    };
  } catch (err) {
    return {
      ready: false,
      source: auth.source,
      apiBase: RESEND_API_BASE,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listResendDomains(ctx?: ToolContext, deps: ResendClientDeps = {}) {
  const token = requireToken(ctx, deps.env);
  const res = await resendRequest<{ data?: RawResendDomain[] }>(
    "GET",
    "/domains",
    token,
    undefined,
    deps,
  );
  const domains = (res.data ?? []).map((d) => compactDomain(d, false));
  return { count: domains.length, domains };
}

export async function getResendDomain(
  domainId: string,
  ctx?: ToolContext,
  deps: ResendClientDeps = {},
) {
  const token = requireToken(ctx, deps.env);
  const domain = await resendRequest<RawResendDomain>(
    "GET",
    `/domains/${encodeURIComponent(domainId)}`,
    token,
    undefined,
    deps,
  );
  return compactDomain(domain, true);
}

export async function listResendApiKeys(ctx?: ToolContext, deps: ResendClientDeps = {}) {
  const token = requireToken(ctx, deps.env);
  const res = await resendRequest<{ data?: JsonObject[] }>(
    "GET",
    "/api-keys",
    token,
    undefined,
    deps,
  );
  const apiKeys = (res.data ?? []).map((k) =>
    pick(k, ["id", "name", "created_at", "last_used_at"]),
  );
  return { count: apiKeys.length, apiKeys };
}

export async function createResendDomain(
  input: {
    name: string;
    region?: ResendRegion | undefined;
    customReturnPath?: string | undefined;
  },
  ctx?: ToolContext,
  deps: ResendClientDeps = {},
) {
  const token = requireToken(ctx, deps.env);
  const name = assertValidResendDomain(input.name);
  const body: Record<string, unknown> = { name };
  if (input.region) body.region = input.region;
  if (input.customReturnPath) body.custom_return_path = input.customReturnPath;
  const created = await resendRequest<RawResendDomain>("POST", "/domains", token, body, deps);
  return compactDomain(created, true);
}

export async function verifyResendDomain(
  domainId: string,
  ctx?: ToolContext,
  deps: ResendClientDeps = {},
) {
  const token = requireToken(ctx, deps.env);
  const res = await resendRequest<JsonObject>(
    "POST",
    `/domains/${encodeURIComponent(domainId)}/verify`,
    token,
    {},
    deps,
  );
  return {
    domainId,
    verificationTriggered: true,
    ...pick(res, ["id", "object"]),
  };
}

export interface CreateResendApiKeyInput {
  name: string;
  permission: ResendKeyPermission;
  domainId?: string | undefined;
  envFile?: { path: string; envKey?: string | undefined } | undefined;
  bitwardenSave?:
    | {
        name: string;
        username?: string | undefined;
        folderId?: string | undefined;
        organizationId?: string | undefined;
      }
    | undefined;
  confirm: string;
}

export async function createResendApiKeyBlind(
  input: CreateResendApiKeyInput,
  ctx: ToolContext,
  deps: ResendClientDeps = {},
) {
  const cleanName = input.name.trim();
  const expectedConfirm = resendKeyConfirmFor(cleanName);
  if (input.confirm !== expectedConfirm) {
    throw new ToolError(`Confirmation mismatch. Expected "${expectedConfirm}".`);
  }
  if (!input.envFile && !input.bitwardenSave) {
    throw new ToolError(
      "Specify at least one blind delivery destination (`envFile` and/or `bitwardenSave`). Raw API keys are never returned to the agent.",
    );
  }
  if (input.domainId && input.permission !== "sending_access") {
    throw new ToolError("`domainId` can only be set when `permission` is `sending_access`.");
  }

  const env = deps.env ?? process.env;
  const allowedRoots = ctx.provider.scope.allowedRoots;
  const targetEnvKey = input.envFile?.envKey?.trim() || "RESEND_API_KEY";
  if (input.envFile) {
    assertBlindEnvFilePath(input.envFile.path, allowedRoots, "resend", env);
  }

  let bwSession: string | null = null;
  if (input.bitwardenSave) {
    if (!deps.saveToBitwarden) {
      resolveBwBinary();
      bwSession = resolveBitwardenSessionToken(env);
    } else {
      bwSession = "mock-session";
    }
  }

  const masterToken = requireToken(ctx, env);
  const body: Record<string, unknown> = {
    name: cleanName,
    permission: input.permission,
  };
  if (input.domainId) body.domain_id = input.domainId;

  const created = await resendRequest<{ id?: string; token?: string }>(
    "POST",
    "/api-keys",
    masterToken,
    body,
    deps,
  );
  const mintedSecret = typeof created.token === "string" ? created.token.trim() : "";
  if (!mintedSecret) {
    throw new ToolError("Resend API did not return a key token when creating the API key.");
  }

  try {
    const deliveredTo: {
      envFile?: { path: string; envKey: string; updatedCount: number; createdCount: number };
      bitwarden?: {
        id: string;
        name: string;
        folderId: string | null;
        organizationId: string | null;
      };
    } = {};

    if (input.envFile) {
      const written = writeBlindEnvUpdates(
        input.envFile.path,
        new Map([[targetEnvKey, mintedSecret]]),
        allowedRoots,
        "resend",
        env,
      );
      deliveredTo.envFile = {
        path: written.path,
        envKey: targetEnvKey,
        updatedCount: written.updatedCount,
        createdCount: written.createdCount,
      };
    }

    if (input.bitwardenSave && bwSession) {
      const saved = deps.saveToBitwarden
        ? await deps.saveToBitwarden(
            {
              name: input.bitwardenSave.name,
              password: mintedSecret,
              username: input.bitwardenSave.username,
              uris: ["https://resend.com/api-keys"],
              folderId: input.bitwardenSave.folderId,
              organizationId: input.bitwardenSave.organizationId,
            },
            bwSession,
          )
        : await createBitwardenLoginInMemory(
            {
              name: input.bitwardenSave.name,
              password: mintedSecret,
              username: input.bitwardenSave.username,
              uris: ["https://resend.com/api-keys"],
              folderId: input.bitwardenSave.folderId,
              organizationId: input.bitwardenSave.organizationId,
            },
            bwSession,
            env,
          );
      deliveredTo.bitwarden = saved;
    }

    return {
      keyId: created.id ?? null,
      name: cleanName,
      permission: input.permission,
      domainId: input.domainId ?? null,
      deliveredTo,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ToolError(maskSecretsInText(msg, [mintedSecret, masterToken]));
  }
}
