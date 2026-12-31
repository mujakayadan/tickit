import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { resolvePersonaEnv } from "./env.ts";
import { opsHome } from "./lib/core/config.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";
import type { JobRecord, PersonaProfile, PersonaStyleProfile } from "./types.ts";

export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const CACHE_KEY_RE = /^[a-f0-9]{64}$/;
export const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

export function personaDir(): string {
  const override = resolvePersonaEnv("OPS_PERSONA_DIR");
  return override || join(opsHome(), "persona");
}

export function profilesDir(): string {
  return join(personaDir(), "profiles");
}

export function cacheDir(): string {
  return join(personaDir(), "cache");
}

export function jobsDir(): string {
  return join(personaDir(), "jobs");
}

export function assetsDir(): string {
  return join(personaDir(), "assets");
}

export function stylesDir(): string {
  return join(personaDir(), "styles");
}

export function ensureVaultDirs(): void {
  mkdirSync(profilesDir(), { recursive: true });
  mkdirSync(cacheDir(), { recursive: true });
  mkdirSync(jobsDir(), { recursive: true });
  mkdirSync(assetsDir(), { recursive: true });
  mkdirSync(stylesDir(), { recursive: true });
}

export function assertProfileName(name: string): string {
  const trimmed = name.trim();
  if (!PROFILE_NAME_RE.test(trimmed)) {
    throw new ToolError(`invalid profile name "${name}": must match ${PROFILE_NAME_RE.source}`);
  }
  return trimmed;
}

export function profilePath(name: string): string {
  return join(profilesDir(), `${assertProfileName(name)}.json`);
}

export function listProfiles(): PersonaProfile[] {
  const dir = profilesDir();
  if (!existsSync(dir)) return [];
  const out: PersonaProfile[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, entry), "utf8")) as PersonaProfile;
      if (parsed && typeof parsed.name === "string") {
        out.push(parsed);
      }
    } catch {
      // Ignore corrupt profile entries so one bad file does not block listing.
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function getProfile(name: string): PersonaProfile | null {
  const file = profilePath(name);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as PersonaProfile;
}

export function saveProfile(profile: PersonaProfile): PersonaProfile {
  ensureVaultDirs();
  const safeName = assertProfileName(profile.name);
  const next: PersonaProfile = { ...profile, name: safeName };
  writeFileSync(profilePath(safeName), `${JSON.stringify(next, null, 2)}\n`, {
    mode: 0o600,
  });
  return next;
}

export function deleteProfile(name: string): boolean {
  const file = profilePath(name);
  const styleFile = styleProfilePath(name);
  const existed = existsSync(file) || existsSync(styleFile);
  if (!existed) return false;
  rmSync(file, { force: true });
  rmSync(styleFile, { force: true });
  return true;
}

export function styleProfilePath(name: string): string {
  return join(stylesDir(), `${assertProfileName(name)}.json`);
}

export function getStyleProfile(name: string): PersonaStyleProfile | null {
  const file = styleProfilePath(name);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as PersonaStyleProfile;
}

export function saveStyleProfile(styleProfile: PersonaStyleProfile): PersonaStyleProfile {
  ensureVaultDirs();
  const safeName = assertProfileName(styleProfile.profile);
  const next: PersonaStyleProfile = { ...styleProfile, profile: safeName };
  writeFileSync(styleProfilePath(safeName), `${JSON.stringify(next, null, 2)}\n`, {
    mode: 0o600,
  });
  return next;
}

export function computeCacheKey(parts: Record<string, unknown>): string {
  const canonical = JSON.stringify(parts, Object.keys(parts).sort());
  return createHash("sha256").update(canonical).digest("hex");
}

export function cacheEntryDir(key: string): string {
  if (!CACHE_KEY_RE.test(key)) {
    throw new ToolError(`invalid cache key "${key}"`);
  }
  return join(cacheDir(), key);
}

export function readCacheMeta<T>(key: string): T | null {
  const metaPath = join(cacheEntryDir(key), "meta.json");
  if (!existsSync(metaPath)) return null;
  try {
    return JSON.parse(readFileSync(metaPath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function writeCacheMeta<T>(key: string, meta: T): string {
  const dir = cacheEntryDir(key);
  mkdirSync(dir, { recursive: true });
  const metaPath = join(dir, "meta.json");
  writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, {
    mode: 0o600,
  });
  return metaPath;
}

export function fileSha256(filePath: string): string {
  if (!existsSync(filePath)) {
    throw new ToolError(`file not found: ${filePath}`);
  }
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new ToolError(`path is not a file: ${filePath}`);
  }
  if (st.size > MAX_UPLOAD_BYTES) {
    throw new ToolError(
      `file exceeds ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB limit: ${filePath}`,
    );
  }
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function safeJobFile(jobId: string): string {
  const safe = jobId.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safe || safe.length > 160) {
    throw new ToolError(`invalid jobId "${jobId}"`);
  }
  return join(jobsDir(), `${safe}.json`);
}

export function saveJobRecord(record: JobRecord): JobRecord {
  ensureVaultDirs();
  writeFileSync(safeJobFile(record.jobId), `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  return record;
}

export function getJobRecord(jobId: string): JobRecord | null {
  const file = safeJobFile(jobId);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as JobRecord;
}

export function vaultStats(): {
  dir: string;
  profileCount: number;
  styleProfileCount: number;
  cacheEntries: number;
  jobCount: number;
} {
  const dir = personaDir();
  const profileCount = listProfiles().length;
  const styleProfileCount = existsSync(stylesDir())
    ? readdirSync(stylesDir()).filter((e) => e.endsWith(".json")).length
    : 0;
  const cacheEntries = existsSync(cacheDir())
    ? readdirSync(cacheDir()).filter((e) => CACHE_KEY_RE.test(e)).length
    : 0;
  const jobCount = existsSync(jobsDir())
    ? readdirSync(jobsDir()).filter((e) => e.endsWith(".json")).length
    : 0;
  return { dir, profileCount, styleProfileCount, cacheEntries, jobCount };
}
