import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const PERSONA_ENV_KEYS = [
  "ELEVENLABS_API_KEY",
  "HEYGEN_API_KEY",
  "TAVUS_API_KEY",
  "OPS_PERSONA_LOCAL_URL",
  "OPS_PERSONA_DIR",
] as const;

export type PersonaEnvKey = (typeof PERSONA_ENV_KEYS)[number];
export type PersonaEnvSource = "env" | "file" | "registry" | "none";

export interface PersonaEnvOptions {
  env?: NodeJS.ProcessEnv | undefined;
  opsHomeDir?: string | undefined;
  envFilePath?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  registryLookup?: ((key: PersonaEnvKey) => string | undefined) | false | undefined;
}

const ALLOWLIST = new Set<string>(PERSONA_ENV_KEYS);
const REGISTRY_CACHE_TTL_MS = 5_000;
const REGISTRY_TIMEOUT_MS = 1_500;

let registryCache: {
  expiresAt: number;
  values: Partial<Record<PersonaEnvKey, string>>;
} | null = null;

export function isPersonaEnvKey(key: string): key is PersonaEnvKey {
  return ALLOWLIST.has(key);
}

export function clearPersonaEnvCache(): void {
  registryCache = null;
}

export function personaEnvFilePath(opts?: PersonaEnvOptions): string | null {
  if (opts?.envFilePath) return opts.envFilePath;
  if (opts?.opsHomeDir) return join(opts.opsHomeDir, "persona.env");
  const env = opts?.env ?? process.env;
  const opsHomeOverride = env.OPS_HOME?.trim();
  if (opsHomeOverride) return join(opsHomeOverride, "persona.env");
  if (opts?.env !== undefined) return null;
  return join(homedir(), ".ops", "persona.env");
}

function unquoteDotenvValue(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith('"')) {
    let out = "";
    let escaped = false;
    for (let i = 1; i < trimmed.length; i++) {
      const ch = trimmed[i] ?? "";
      if (escaped) {
        if (ch === "n") out += "\n";
        else if (ch === "r") out += "\r";
        else if (ch === "t") out += "\t";
        else out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        return out.trim();
      }
      out += ch;
    }
    return out.trim();
  }

  if (trimmed.startsWith("'")) {
    const end = trimmed.indexOf("'", 1);
    return (end >= 0 ? trimmed.slice(1, end) : trimmed.slice(1)).trim();
  }

  return trimmed.replace(/\s+#.*$/, "").trim();
}

/** Parse allowlisted persona KEY=VALUE entries from dotenv text without logging values. */
export function parsePersonaDotenv(raw: string): Partial<Record<PersonaEnvKey, string>> {
  const out: Partial<Record<PersonaEnvKey, string>> = {};
  const cleaned = raw.replace(/^\uFEFF/, "");
  for (const line of cleaned.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    const key = match[1] ?? "";
    if (!isPersonaEnvKey(key)) continue;
    const value = unquoteDotenvValue(match[2] ?? "");
    if (value) {
      out[key] = value;
    }
  }
  return out;
}

function readPersonaEnvFile(filePath: string): Partial<Record<PersonaEnvKey, string>> {
  if (!existsSync(filePath)) return {};
  try {
    return parsePersonaDotenv(readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

function lookupCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct !== undefined) return direct;
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

/** Parse `reg.exe query HKCU\Environment` output for allowlisted persona keys. */
export function parseWindowsRegistryEnv(
  stdout: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Partial<Record<PersonaEnvKey, string>> {
  const out: Partial<Record<PersonaEnvKey, string>> = {};
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s{2,}([A-Za-z_][A-Za-z0-9_]*)\s+(REG_(?:EXPAND_)?SZ)\s+(.+)$/.exec(line);
    if (!match) continue;
    const key = match[1] ?? "";
    if (!isPersonaEnvKey(key)) continue;
    const regType = match[2] ?? "REG_SZ";
    let value = (match[3] ?? "").trim();
    if (regType === "REG_EXPAND_SZ" && value.includes("%")) {
      value = value.replace(/%([^%]+)%/g, (full, varName: string) => {
        const expanded = lookupCaseInsensitive(baseEnv, varName);
        return expanded !== undefined ? expanded : full;
      });
    }
    if (value) {
      out[key] = value;
    }
  }
  return out;
}

function readWindowsUserEnv(baseEnv: NodeJS.ProcessEnv): Partial<Record<PersonaEnvKey, string>> {
  const now = Date.now();
  if (registryCache && registryCache.expiresAt > now) {
    return registryCache.values;
  }
  let values: Partial<Record<PersonaEnvKey, string>> = {};
  try {
    const stdout = execFileSync("reg.exe", ["query", "HKCU\\Environment"], {
      encoding: "utf8",
      timeout: REGISTRY_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    values = parseWindowsRegistryEnv(stdout, baseEnv);
  } catch {
    values = {};
  }
  registryCache = {
    expiresAt: now + REGISTRY_CACHE_TTL_MS,
    values,
  };
  return values;
}

export function resolvePersonaEnvWithSource(
  key: PersonaEnvKey,
  opts?: PersonaEnvOptions,
): { value: string | undefined; source: PersonaEnvSource } {
  if (!isPersonaEnvKey(key)) {
    return { value: undefined, source: "none" };
  }

  const env = opts?.env ?? process.env;
  const direct = env[key]?.trim();
  if (direct) {
    return { value: direct, source: "env" };
  }

  const filePath = personaEnvFilePath(opts);
  if (filePath) {
    const fromFile = readPersonaEnvFile(filePath)[key]?.trim();
    if (fromFile) {
      return { value: fromFile, source: "file" };
    }
  }

  const platform = opts?.platform ?? process.platform;
  if (platform === "win32" && opts?.registryLookup !== false) {
    if (typeof opts?.registryLookup === "function") {
      const fromCustomReg = opts.registryLookup(key)?.trim();
      if (fromCustomReg) {
        return { value: fromCustomReg, source: "registry" };
      }
    } else {
      const isolated =
        opts?.env !== undefined ||
        opts?.opsHomeDir !== undefined ||
        opts?.envFilePath !== undefined ||
        Boolean(env.OPS_HOME?.trim());
      if (!isolated) {
        const fromReg = readWindowsUserEnv(env)[key]?.trim();
        if (fromReg) {
          return { value: fromReg, source: "registry" };
        }
      }
    }
  }

  return { value: undefined, source: "none" };
}

export function resolvePersonaEnv(
  key: PersonaEnvKey,
  opts?: PersonaEnvOptions,
): string | undefined {
  return resolvePersonaEnvWithSource(key, opts).value;
}
