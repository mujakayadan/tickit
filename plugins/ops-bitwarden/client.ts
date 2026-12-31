import { randomInt } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { opsHome } from "./lib/core/config.ts";
import { checkPath, isWithinRoot } from "./lib/core/paths.ts";
import { redact } from "./lib/core/redact.ts";
import { notFlag, ToolError } from "./lib/core/schema-helpers.ts";
import type { Cli, ProviderConfig } from "./lib/core/types.ts";

export interface BwStatusRaw {
  serverUrl?: string | null;
  lastSync?: string | null;
  userEmail?: string | null;
  userId?: string | null;
  status?: string;
}

export interface BwFolderRaw {
  id?: string | null;
  name?: string | null;
}

export interface BwCollectionRaw {
  id?: string | null;
  organizationId?: string | null;
  name?: string | null;
}

export interface BwFieldRaw {
  name?: string | null;
  value?: string | null;
  type?: number;
  linkedId?: number | null;
}

export interface BwUriRaw {
  match?: number | null;
  uri?: string | null;
}

export interface BwLoginRaw {
  username?: string | null;
  password?: string | null;
  totp?: string | null;
  passwordRevisionDate?: string | null;
  uris?: BwUriRaw[] | null;
}

export interface BwItemRaw {
  id?: string | null;
  organizationId?: string | null;
  folderId?: string | null;
  type?: number;
  reprompt?: number;
  name?: string | null;
  notes?: string | null;
  favorite?: boolean;
  creationDate?: string | null;
  revisionDate?: string | null;
  deletedDate?: string | null;
  collectionIds?: string[] | null;
  fields?: BwFieldRaw[] | null;
  login?: BwLoginRaw | null;
  card?: unknown;
  identity?: unknown;
  sshKey?: unknown;
  passwordHistory?: unknown;
}

export interface SanitizedStatus {
  status: string;
  unlocked: boolean;
  serverUrl: string | null;
  lastSync: string | null;
  userEmail: string | null;
  userId: string | null;
  sessionConfigured: boolean;
  remediation?: string;
}

export interface SanitizedFolder {
  id: string | null;
  name: string;
}

export interface SanitizedCollection {
  id: string;
  organizationId: string | null;
  name: string;
}

export type ItemTypeName = "login" | "note" | "card" | "identity" | "sshKey" | "unknown";
export type FieldTypeName = "text" | "hidden" | "boolean" | "linked" | "unknown";

export interface CustomFieldMetadata {
  name: string;
  type: FieldTypeName;
}

export interface SanitizedItemMetadata {
  id: string;
  name: string;
  type: number;
  typeName: ItemTypeName;
  folderId: string | null;
  organizationId: string | null;
  collectionIds: string[];
  username: string | null;
  uris: string[];
  customFields: CustomFieldMetadata[];
  favorite: boolean;
  hasPassword: boolean;
  hasTotp: boolean;
  hasNotes: boolean;
  creationDate: string | null;
  revisionDate: string | null;
  deletedDate: string | null;
}

export type EnvSource = "password" | "username" | "totp" | "notes" | "field";

export interface EnvMapping {
  envKey: string;
  itemId: string;
  source: EnvSource;
  fieldName?: string | undefined;
}

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
// Exclude quotes, backslashes, and spaces so generated passwords stay safe across env files and shells.
const SYMBOLS = "!@#$%^&*()-_=+[]{}:,.?";
const ENV_FILE_NAME_RE = /^(?:\.env(?:\.[A-Za-z0-9._-]+)?|[A-Za-z0-9._-]+\.env)$/;
const ENV_LINE_RE = /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=.*)$/;
const SAFE_UNQUOTED_ENV_VALUE_RE = /^[A-Za-z0-9_./:@+~-]+$/;
export const ALLOWED_OPS_HOME_ENV_FILES: ReadonlySet<string> = new Set([
  "yarba.env",
  "persona.env",
  "inhouse.env",
  "resend.env",
]);

function itemTypeName(type: number | undefined): ItemTypeName {
  switch (type) {
    case 1:
      return "login";
    case 2:
      return "note";
    case 3:
      return "card";
    case 4:
      return "identity";
    case 5:
      return "sshKey";
    default:
      return "unknown";
  }
}

function fieldTypeName(type: number | undefined): FieldTypeName {
  switch (type) {
    case 0:
      return "text";
    case 1:
      return "hidden";
    case 2:
      return "boolean";
    case 3:
      return "linked";
    default:
      return "unknown";
  }
}

export type BitwardenSessionSource = "env" | "file" | "none";

export interface BitwardenSessionResolution {
  session: string | null;
  source: BitwardenSessionSource;
  sessionPath: string;
}

function resolveOpsHomeForEnv(env: NodeJS.ProcessEnv): string | null {
  if (env.OPS_HOME?.trim()) return env.OPS_HOME.trim();
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (home) return join(home, ".ops");
  return env === process.env ? opsHome() : null;
}

/** Path to the live Bitwarden session file (`~/.ops/bitwarden.session`, honoring `OPS_HOME`). */
export function bitwardenSessionPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = resolveOpsHomeForEnv(env) ?? opsHome();
  return join(dir, "bitwarden.session");
}

/** Resolve the active Bitwarden session from `~/.ops/bitwarden.session` (live) or `BW_SESSION`. */
export function resolveBitwardenSession(
  env: NodeJS.ProcessEnv = process.env,
): BitwardenSessionResolution {
  const opsDir = resolveOpsHomeForEnv(env);
  const sessionPath = join(opsDir ?? opsHome(), "bitwarden.session");
  if (opsDir && existsSync(sessionPath)) {
    try {
      const raw = readFileSync(sessionPath, "utf8").trim();
      if (raw) {
        return { session: raw, source: "file", sessionPath };
      }
    } catch {
      // Fall through to env check when file cannot be read.
    }
  }
  const fromEnv = env.BW_SESSION?.trim();
  if (fromEnv) {
    return { session: fromEnv, source: "env", sessionPath };
  }
  return { session: null, source: "none", sessionPath };
}

/** Atomically save a Bitwarden session key to `~/.ops/bitwarden.session` with mode `0600`. */
export function writeBitwardenSession(
  rawSession: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const session = rawSession.trim();
  if (!session) {
    throw new ToolError("Refusing to write an empty Bitwarden session key.");
  }
  const target = bitwardenSessionPath(env);
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${session}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // Windows ACLs govern user profile ownership.
  }
  renameSync(tmp, target);
  try {
    chmodSync(target, 0o600);
  } catch {
    // Windows ACLs govern user profile ownership.
  }
  return target;
}

/** Delete `~/.ops/bitwarden.session` if present. Returns true if a file was removed. */
export function clearBitwardenSession(env: NodeJS.ProcessEnv = process.env): boolean {
  const target = bitwardenSessionPath(env);
  if (!existsSync(target)) return false;
  rmSync(target, { force: true });
  return true;
}

/** True when a non-empty Bitwarden session is available from ~/.ops/bitwarden.session or BW_SESSION. */
export function hasSessionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveBitwardenSession(env).session !== null;
}

export const BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION =
  "Ask the user directly in-flow to run `ops bitwarden unlock` in their terminal (writes `~/.ops/bitwarden.session` at mode 0600 and takes effect live on the very next tool call with zero restart — do not abandon the task or ask for credentials in chat), then retry once they confirm.";

export const BITWARDEN_IN_FLOW_LOGIN_REMEDIATION =
  "Ask the user directly in-flow to run `bw login` and `ops bitwarden unlock` in their terminal (`~/.ops/bitwarden.session` at mode 0600 takes effect live on the very next tool call with zero restart — do not abandon the task or ask for credentials in chat), then retry once they confirm.";

/** Require a live Bitwarden session from ~/.ops/bitwarden.session or BW_SESSION; never accepts session tokens via MCP args. */
export function assertSessionEnv(env: NodeJS.ProcessEnv = process.env): void {
  if (!hasSessionEnv(env)) {
    throw new ToolError(
      `Missing BW_SESSION in host environment or ~/.ops/bitwarden.session. ${BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION} (Alternative: \`bw unlock --raw\` and export BW_SESSION.)`,
    );
  }
}

function normalizeBwError(err: unknown): ToolError {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const safe = redact(rawMessage);
  if (/vault is locked|session key is invalid/i.test(safe)) {
    return new ToolError(
      `Bitwarden vault is locked (missing or expired BW_SESSION). ${BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION}`,
    );
  }
  if (/not logged in|unauthenticated/i.test(safe)) {
    return new ToolError(`Bitwarden CLI is not logged in. ${BITWARDEN_IN_FLOW_LOGIN_REMEDIATION}`);
  }
  if (/more than one result/i.test(safe)) {
    return new ToolError(
      "Multiple Bitwarden items matched that query. Pass the exact item UUID from bitwarden_search_items.",
    );
  }
  if (/not found/i.test(safe)) {
    return new ToolError("Bitwarden object not found.");
  }
  return new ToolError(safe);
}

function bwSessionCliEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  const { session } = resolveBitwardenSession(env);
  return session ? { BW_SESSION: session } : undefined;
}

async function runBwJson<T>(
  cli: Cli,
  args: string[],
  options?: { input?: string; env?: NodeJS.ProcessEnv },
): Promise<T> {
  const cliEnv = bwSessionCliEnv(options?.env);
  try {
    return await cli<T>(args, {
      parse: "json",
      ...(options?.input !== undefined ? { input: options.input } : {}),
      ...(cliEnv ? { env: cliEnv } : {}),
    });
  } catch (err) {
    throw normalizeBwError(err);
  }
}

async function runBwText(
  cli: Cli,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const cliEnv = bwSessionCliEnv(env);
  try {
    return await cli(args, { parse: "text", ...(cliEnv ? { env: cliEnv } : {}) });
  } catch (err) {
    throw normalizeBwError(err);
  }
}

/** Base64-encode JSON payload for `bw create` / `bw edit` stdin. */
export function encodeBwPayload(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

/** Strip any session token and project safe vault status fields only. */
export function sanitizeStatus(
  raw: BwStatusRaw,
  env: NodeJS.ProcessEnv = process.env,
): SanitizedStatus {
  const status = typeof raw.status === "string" && raw.status ? raw.status : "unknown";
  const unlocked = status === "unlocked";
  const sessionConfigured = hasSessionEnv(env);
  const remediation =
    status === "unauthenticated"
      ? BITWARDEN_IN_FLOW_LOGIN_REMEDIATION
      : !unlocked || !sessionConfigured
        ? BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION
        : undefined;
  return {
    status,
    unlocked,
    serverUrl: raw.serverUrl ?? null,
    lastSync: raw.lastSync ?? null,
    userEmail: raw.userEmail ?? null,
    userId: raw.userId ?? null,
    sessionConfigured,
    ...(remediation ? { remediation } : {}),
  };
}

/** Project safe folder metadata only. */
export function sanitizeFolder(raw: BwFolderRaw): SanitizedFolder {
  return {
    id: raw.id ?? null,
    name: raw.name ?? "",
  };
}

/** Project safe collection metadata only. */
export function sanitizeCollection(raw: BwCollectionRaw): SanitizedCollection {
  return {
    id: raw.id ?? "",
    organizationId: raw.organizationId ?? null,
    name: raw.name ?? "",
  };
}

/**
 * Explicit allowlist projection for Bitwarden items.
 * Never copies `login.password`, `login.totp`, `notes`, `card`, `identity`,
 * `sshKey`, `passwordHistory`, or custom field `value`s.
 */
export function sanitizeItemMetadata(raw: BwItemRaw): SanitizedItemMetadata {
  const uris = (raw.login?.uris ?? [])
    .map((u) => u?.uri)
    .filter((u): u is string => typeof u === "string" && u.length > 0);
  const customFields: CustomFieldMetadata[] = (raw.fields ?? []).map((f) => ({
    name: f?.name ?? "",
    type: fieldTypeName(f?.type),
  }));
  const collectionIds = Array.isArray(raw.collectionIds)
    ? raw.collectionIds.filter((c): c is string => typeof c === "string")
    : [];

  return {
    id: raw.id ?? "",
    name: raw.name ?? "",
    type: typeof raw.type === "number" ? raw.type : 0,
    typeName: itemTypeName(raw.type),
    folderId: raw.folderId ?? null,
    organizationId: raw.organizationId ?? null,
    collectionIds,
    username: raw.login?.username ?? null,
    uris,
    customFields,
    favorite: Boolean(raw.favorite),
    hasPassword: Boolean(raw.login?.password),
    hasTotp: Boolean(raw.login?.totp),
    hasNotes: Boolean(raw.notes),
    creationDate: raw.creationDate ?? null,
    revisionDate: raw.revisionDate ?? null,
    deletedDate: raw.deletedDate ?? null,
  };
}

/** Read current Bitwarden CLI status without requiring an unlocked vault. */
export async function getVaultStatus(
  cli: Cli,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SanitizedStatus> {
  const raw = await runBwJson<BwStatusRaw>(cli, ["status"], { env });
  return sanitizeStatus(raw, env);
}

/** Onboarding readiness check: requires logged-in, unlocked vault with BW_SESSION. */
export async function getWhoami(
  cli: Cli,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  email: string | null;
  userEmail: string | null;
  userId: string | null;
  serverUrl: string | null;
  lastSync: string | null;
  status: "unlocked";
}> {
  const st = await getVaultStatus(cli, env);
  if (st.status === "unauthenticated") {
    throw new ToolError(`Bitwarden CLI is not logged in. ${BITWARDEN_IN_FLOW_LOGIN_REMEDIATION}`);
  }
  if (!st.unlocked || !st.sessionConfigured) {
    throw new ToolError(
      `Bitwarden vault is locked or BW_SESSION is missing. ${BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION}`,
    );
  }
  return {
    email: st.userEmail,
    userEmail: st.userEmail,
    userId: st.userId,
    serverUrl: st.serverUrl,
    lastSync: st.lastSync,
    status: "unlocked",
  };
}

/** List vault folders (metadata only). */
export async function listFolders(
  cli: Cli,
  search?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SanitizedFolder[]> {
  assertSessionEnv(env);
  const args = ["list", "folders"];
  if (search) args.push("--search", notFlag(search, "search"));
  const folders = await runBwJson<BwFolderRaw[]>(cli, args, { env });
  return (Array.isArray(folders) ? folders : []).map(sanitizeFolder);
}

/** List vault collections (metadata only). */
export async function listCollections(
  cli: Cli,
  opts: { search?: string; organizationId?: string } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<SanitizedCollection[]> {
  assertSessionEnv(env);
  const args = ["list", "collections"];
  if (opts.search) args.push("--search", notFlag(opts.search, "search"));
  if (opts.organizationId)
    args.push("--organizationid", notFlag(opts.organizationId, "organizationId"));
  const collections = await runBwJson<BwCollectionRaw[]>(cli, args, { env });
  return (Array.isArray(collections) ? collections : []).map(sanitizeCollection);
}

/** Search vault items and return strictly sanitized metadata only. */
export async function searchItems(
  cli: Cli,
  opts: {
    search?: string;
    url?: string;
    folderId?: string;
    collectionId?: string;
    organizationId?: string;
    trash?: boolean;
    limit?: number;
  } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<SanitizedItemMetadata[]> {
  assertSessionEnv(env);
  const args = ["list", "items"];
  if (opts.search) args.push("--search", notFlag(opts.search, "search"));
  if (opts.url) args.push("--url", notFlag(opts.url, "url"));
  if (opts.folderId) args.push("--folderid", notFlag(opts.folderId, "folderId"));
  if (opts.collectionId) args.push("--collectionid", notFlag(opts.collectionId, "collectionId"));
  if (opts.organizationId) {
    args.push("--organizationid", notFlag(opts.organizationId, "organizationId"));
  }
  if (opts.trash) args.push("--trash");

  const items = await runBwJson<BwItemRaw[]>(cli, args, { env });
  const limit = opts.limit ?? 50;
  return (Array.isArray(items) ? items : []).slice(0, limit).map(sanitizeItemMetadata);
}

/** Fetch one item and return strictly sanitized metadata only. */
export async function getItemMetadata(
  cli: Cli,
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SanitizedItemMetadata> {
  assertSessionEnv(env);
  const safeId = notFlag(id, "id");
  const item = await runBwJson<BwItemRaw>(cli, ["get", "item", safeId], { env });
  return sanitizeItemMetadata(item);
}

/** Generate a high-entropy password in Node using CSPRNG with guaranteed character-class diversity. */
export function generateHighEntropyPassword(length = 32, includeSymbols = true): string {
  if (!Number.isInteger(length) || length < 20 || length > 128) {
    throw new ToolError("Password length must be an integer between 20 and 128.");
  }
  const pools = includeSymbols ? [UPPER, LOWER, DIGITS, SYMBOLS] : [UPPER, LOWER, DIGITS];
  const alphabet = pools.join("");
  const chars: string[] = pools.map((pool) => pool[randomInt(pool.length)] ?? "A");
  while (chars.length < length) {
    chars.push(alphabet[randomInt(alphabet.length)] ?? "a");
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = chars[i] ?? "";
    chars[i] = chars[j] ?? "";
    chars[j] = tmp;
  }
  return chars.join("");
}

/** Extract a mapped secret value from a Bitwarden item without exposing it in errors. */
export function extractSecretField(item: BwItemRaw, mapping: EnvMapping): string {
  let raw: string | null | undefined;
  switch (mapping.source) {
    case "password":
      raw = item.login?.password;
      break;
    case "username":
      raw = item.login?.username;
      break;
    case "totp":
      raw = item.login?.totp;
      break;
    case "notes":
      raw = item.notes;
      break;
    case "field": {
      const target = mapping.fieldName?.trim();
      if (!target) {
        throw new ToolError(
          `Mapping for ${mapping.envKey} with source "field" requires fieldName.`,
        );
      }
      const match = (item.fields ?? []).find((f) => f?.name === target);
      if (!match) {
        throw new ToolError(
          `Custom field "${target}" was not found on Bitwarden item "${item.id ?? mapping.itemId}".`,
        );
      }
      raw = match.value;
      break;
    }
    default: {
      const unreachable: never = mapping.source;
      throw new Error(`Unhandled env source: ${String(unreachable)}`);
    }
  }
  if (raw === null || raw === undefined || raw.length === 0) {
    throw new ToolError(
      `Bitwarden item "${item.id ?? mapping.itemId}" has no ${mapping.source} value for ${mapping.envKey}.`,
    );
  }
  if (raw.includes("\0")) {
    throw new ToolError(`Value for ${mapping.envKey} contains a NUL byte and cannot be written.`);
  }
  return raw;
}

function assertNonSymlinkFileSlot(candidate: string): void {
  try {
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new ToolError(`Refusing to write through symlink "${candidate}".`);
    }
    if (stat.isDirectory()) {
      throw new ToolError(`Target path "${candidate}" is a directory.`);
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ToolError(
        `Cannot inspect target path "${candidate}": ${redact(err instanceof Error ? err.message : String(err))}`,
      );
    }
  }
}

/** Validate that a target .env path is absolute, inside scope (or an allowlisted ~/.ops/<provider>.env slot), non-symlink, and an env filename. */
export function assertEnvTargetPath(
  rawPath: string,
  allowedRoots?: string[],
  env: NodeJS.ProcessEnv = process.env,
): string {
  const normalized = normalize(rawPath);
  if (!isAbsolute(normalized) || rawPath.split(/[\\/]/).includes("..")) {
    throw new ToolError("path must be absolute and must not contain '..'");
  }
  const opsDir = resolve(resolveOpsHomeForEnv(env) ?? opsHome());
  const rawName = basename(normalized);
  const lowerName = rawName.toLowerCase();
  const parent = dirname(normalized);
  const isDirectOpsChild =
    relative(opsDir, resolve(parent)) === "" ||
    (process.platform === "win32" && resolve(parent).toLowerCase() === opsDir.toLowerCase());

  if (isDirectOpsChild && ALLOWED_OPS_HOME_ENV_FILES.has(lowerName)) {
    let parentIsDir = false;
    try {
      const parentStat = lstatSync(parent);
      if (parentStat.isSymbolicLink()) {
        throw new ToolError(`Refusing to write through symlink "${parent}".`);
      }
      parentIsDir = parentStat.isDirectory();
    } catch (err) {
      if (err instanceof ToolError) throw err;
      parentIsDir = false;
    }
    if (!parentIsDir) {
      throw new ToolError(`Target directory "${parent}" does not exist.`);
    }
    const realParent = realpathSync(parent);
    const realOpsDir = existsSync(opsDir) ? realpathSync(opsDir) : opsDir;
    if (
      relative(realOpsDir, realParent) !== "" &&
      !(process.platform === "win32" && realParent.toLowerCase() === realOpsDir.toLowerCase())
    ) {
      throw new ToolError(`Refusing to write through symlink "${parent}".`);
    }
    const canonicalTarget = join(parent, lowerName);
    assertNonSymlinkFileSlot(canonicalTarget);
    return canonicalTarget;
  }

  const safe = checkPath(rawPath, allowedRoots, "bitwarden");
  const safeParent = dirname(safe);
  const realOpsDir = existsSync(opsDir) ? realpathSync(opsDir) : opsDir;
  const realSafeCandidate = existsSync(safeParent)
    ? join(realpathSync(safeParent), basename(safe))
    : safe;
  if (isWithinRoot(safe, opsDir) || isWithinRoot(realSafeCandidate, realOpsDir)) {
    throw new ToolError(
      `Refusing to write .env file inside ops home (${opsDir}); only direct provider env files (${[...ALLOWED_OPS_HOME_ENV_FILES].join(", ")}) are permitted.`,
    );
  }
  if (safe.split(/[\\/]/).includes(".git")) {
    throw new ToolError("Refusing to write .env file inside a .git directory.");
  }
  const name = basename(safe);
  if (!ENV_FILE_NAME_RE.test(name)) {
    throw new ToolError(`Target file "${name}" must be named .env, .env.<suffix>, or <name>.env.`);
  }
  let parentIsDir = false;
  try {
    parentIsDir = statSync(safeParent).isDirectory();
  } catch {
    parentIsDir = false;
  }
  if (!parentIsDir) {
    throw new ToolError(`Target directory "${safeParent}" does not exist.`);
  }
  assertNonSymlinkFileSlot(safe);
  return safe;
}

/** Format an env value cleanly, quoting and escaping only when needed. */
export function formatEnvValue(value: string): string {
  if (SAFE_UNQUOTED_ENV_VALUE_RE.test(value)) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

/** Merge key/value updates into existing .env content, preserving comments and unrelated keys. */
export function mergeEnvContent(
  existing: string | null,
  updates: ReadonlyMap<string, string>,
): { content: string; updatedKeys: string[]; createdKeys: string[] } {
  const eol = existing?.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing !== null ? existing.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const updatedSet = new Set<string>();
  const nextLines = lines.map((line) => {
    const match = ENV_LINE_RE.exec(line);
    if (!match) return line;
    const prefix = match[1] ?? "";
    const key = match[2] ?? "";
    const val = updates.get(key);
    if (val === undefined) return line;
    updatedSet.add(key);
    return `${prefix}${key}=${formatEnvValue(val)}`;
  });

  const createdKeys: string[] = [];
  for (const [key, val] of updates) {
    if (updatedSet.has(key)) continue;
    createdKeys.push(key);
    nextLines.push(`${key}=${formatEnvValue(val)}`);
  }

  return {
    content: nextLines.length ? `${nextLines.join(eol)}${eol}` : "",
    updatedKeys: [...updatedSet],
    createdKeys,
  };
}

/**
 * Blind secret broker: fetch mapped Bitwarden item fields in Node and merge into a target .env file
 * with 0o600 permissions, returning only the path and written key names.
 */
export async function injectEnv(
  cli: Cli,
  opts: { targetPath: string; mappings: EnvMapping[]; confirm: string },
  pcfg: ProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  path: string;
  keysWritten: string[];
  updatedCount: number;
  createdCount: number;
}> {
  const safePath = assertEnvTargetPath(opts.targetPath, pcfg.scope.allowedRoots, env);
  const expectedConfirm = `inject:${basename(safePath)}`;
  if (opts.confirm !== expectedConfirm) {
    throw new ToolError(
      `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after the user explicitly approves writing secrets to this file.`,
    );
  }
  assertSessionEnv(env);

  const seenKeys = new Set<string>();
  for (const m of opts.mappings) {
    if (seenKeys.has(m.envKey)) {
      throw new ToolError(`Duplicate envKey "${m.envKey}" in mappings.`);
    }
    seenKeys.add(m.envKey);
    notFlag(m.itemId, "itemId");
  }

  const itemCache = new Map<string, BwItemRaw>();
  for (const m of opts.mappings) {
    if (!itemCache.has(m.itemId)) {
      const item = await runBwJson<BwItemRaw>(cli, ["get", "item", m.itemId], { env });
      itemCache.set(m.itemId, item);
    }
  }

  const updates = new Map<string, string>();
  for (const m of opts.mappings) {
    const item = itemCache.get(m.itemId);
    if (!item) throw new ToolError(`Bitwarden item "${m.itemId}" could not be loaded.`);
    updates.set(m.envKey, extractSecretField(item, m));
  }

  const existing = existsSync(safePath) ? readFileSync(safePath, "utf8") : null;
  const merged = mergeEnvContent(existing, updates);
  const tmpPath = join(
    dirname(safePath),
    `.env.tmp.${process.pid}.${Date.now()}.${randomInt(1_000_000)}`,
  );
  try {
    writeFileSync(tmpPath, merged.content, { encoding: "utf8", mode: 0o600 });
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, safePath);
    chmodSync(safePath, 0o600);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors on temp file.
    }
    throw new ToolError(
      `Failed to write "${safePath}": ${redact(err instanceof Error ? err.message : String(err))}`,
    );
  }

  return {
    path: safePath,
    keysWritten: [...updates.keys()],
    updatedCount: merged.updatedKeys.length,
    createdCount: merged.createdKeys.length,
  };
}

/** Create a new Bitwarden login item with a blindly generated high-entropy password. */
export async function createLoginItem(
  cli: Cli,
  opts: {
    name: string;
    username?: string;
    uris?: string[];
    folderId?: string;
    organizationId?: string;
    collectionIds?: string[];
    length?: number;
    includeSymbols?: boolean;
  },
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  id: string;
  name: string;
  folderId: string | null;
  organizationId: string | null;
  username: string | null;
  creationDate: string | null;
  revisionDate: string | null;
}> {
  assertSessionEnv(env);
  const password = generateHighEntropyPassword(opts.length ?? 32, opts.includeSymbols ?? true);
  const payload = {
    organizationId: opts.organizationId ?? null,
    collectionIds: opts.collectionIds ?? null,
    folderId: opts.folderId ?? null,
    type: 1,
    name: opts.name,
    notes: null,
    favorite: false,
    login: {
      uris: (opts.uris ?? []).map((uri) => ({ match: null, uri })),
      username: opts.username ?? null,
      password,
      totp: null,
    },
  };
  const encoded = encodeBwPayload(payload);
  const args = ["create", "item"];
  if (opts.organizationId) {
    args.push("--organizationid", notFlag(opts.organizationId, "organizationId"));
  }
  const created = await runBwJson<BwItemRaw>(cli, args, { input: encoded, env });
  return {
    id: created.id ?? "",
    name: created.name ?? opts.name,
    folderId: created.folderId ?? null,
    organizationId: created.organizationId ?? null,
    username: created.login?.username ?? null,
    creationDate: created.creationDate ?? null,
    revisionDate: created.revisionDate ?? null,
  };
}

/** Rotate an existing Bitwarden login item's password blindly; never returns the password. */
export async function rotateLoginPassword(
  cli: Cli,
  opts: { id: string; confirm: string; length?: number; includeSymbols?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  id: string;
  name: string;
  revisionDate: string | null;
  passwordRevisionDate: string | null;
  rotated: true;
}> {
  const safeId = notFlag(opts.id, "id");
  const expectedConfirm = `rotate:${safeId}`;
  if (opts.confirm !== expectedConfirm) {
    throw new ToolError(
      `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after the user explicitly approves rotating this item's password.`,
    );
  }
  assertSessionEnv(env);
  const existing = await runBwJson<BwItemRaw>(cli, ["get", "item", safeId], { env });
  if (existing.type !== 1 || !existing.login || typeof existing.login !== "object") {
    throw new ToolError(`Bitwarden item "${safeId}" is not a login item and cannot be rotated.`);
  }
  const nextPassword = generateHighEntropyPassword(opts.length ?? 32, opts.includeSymbols ?? true);
  const updatedPayload: BwItemRaw = {
    ...existing,
    login: {
      ...existing.login,
      password: nextPassword,
    },
  };
  const encoded = encodeBwPayload(updatedPayload);
  const updated = await runBwJson<BwItemRaw>(cli, ["edit", "item", safeId], {
    input: encoded,
    env,
  });
  return {
    id: updated.id ?? safeId,
    name: updated.name ?? existing.name ?? "",
    revisionDate: updated.revisionDate ?? null,
    passwordRevisionDate: updated.login?.passwordRevisionDate ?? null,
    rotated: true,
  };
}

/** Sync local Bitwarden CLI cache with the server. */
export async function syncVault(
  cli: Cli,
  force = false,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ synced: true; lastSync: string | null; serverUrl: string | null }> {
  assertSessionEnv(env);
  await runBwText(cli, force ? ["sync", "--force"] : ["sync"], env);
  const st = await getVaultStatus(cli, env);
  return {
    synced: true,
    lastSync: st.lastSync,
    serverUrl: st.serverUrl,
  };
}

const MAX_SECURE_NOTE_BYTES = 64 * 1024;

/** Validate a local source file for blind Bitwarden Secure Note import. */
export function assertSecureNoteSourcePath(
  rawPath: string,
  allowedRoots: string[] | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const trimmed = rawPath.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new ToolError("sourcePath must be an absolute path to a regular local file.");
  }
  const safePath = checkPath(trimmed, allowedRoots, "bitwarden");
  const opsRoot = resolve(env.OPS_HOME?.trim() || opsHome());
  if (isWithinRoot(safePath, opsRoot)) {
    throw new ToolError(
      `Refusing to import from "${safePath}" inside ~/.ops/; choose a file outside the ops config directory.`,
    );
  }
  if (!existsSync(safePath)) {
    throw new ToolError(`Source file does not exist: "${safePath}".`);
  }
  const lst = lstatSync(safePath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new ToolError(`Source path must be a regular non-symlink file: "${safePath}".`);
  }
  const realPath = realpathSync(safePath);
  if (isWithinRoot(realPath, opsRoot)) {
    throw new ToolError(
      `Refusing to import from "${safePath}" resolving inside ~/.ops/; choose a file outside the ops config directory.`,
    );
  }
  if (lst.size < 1 || lst.size > MAX_SECURE_NOTE_BYTES) {
    throw new ToolError(
      `Source file size must be between 1 and ${MAX_SECURE_NOTE_BYTES} bytes (got ${lst.size}).`,
    );
  }
  return safePath;
}

/** Blindly import a local UTF-8 file into a new Bitwarden Secure Note without exposing contents. */
export async function importSecureNoteFromFile(
  cli: Cli,
  opts: {
    name: string;
    sourcePath: string;
    folderId?: string;
    organizationId?: string;
    collectionIds?: string[];
    allowDuplicate?: boolean;
    confirm: string;
  },
  pcfg: ProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  id: string;
  name: string;
  type: "secure_note";
  folderId: string | null;
  organizationId: string | null;
  sourcePath: string;
  verified: true;
  creationDate: string | null;
  revisionDate: string | null;
}> {
  const cleanName = opts.name.trim();
  if (!cleanName) throw new ToolError("name must not be empty.");
  const safePath = assertSecureNoteSourcePath(opts.sourcePath, pcfg.scope.allowedRoots, env);
  const expectedConfirm = `import-note:${basename(safePath)}`;
  if (opts.confirm !== expectedConfirm) {
    throw new ToolError(
      `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after the user explicitly approves importing "${basename(safePath)}".`,
    );
  }
  assertSessionEnv(env);

  const rawBuf = readFileSync(safePath);
  if (rawBuf.includes(0)) {
    throw new ToolError(
      `Source file "${safePath}" appears to be binary (contains NUL bytes); only UTF-8 text files can be imported as Secure Notes.`,
    );
  }
  const fileContent = rawBuf.toString("utf8");
  if (!fileContent.trim()) {
    throw new ToolError(`Source file "${safePath}" is empty or whitespace-only.`);
  }

  if (!opts.allowDuplicate) {
    const existingItems = await runBwJson<BwItemRaw[]>(
      cli,
      ["list", "items", "--search", cleanName],
      { env },
    );
    const duplicate = (Array.isArray(existingItems) ? existingItems : []).find(
      (item) =>
        !item.deletedDate && (item.name ?? "").trim().toLowerCase() === cleanName.toLowerCase(),
    );
    if (duplicate) {
      throw new ToolError(
        `A Bitwarden item named "${duplicate.name ?? cleanName}" already exists (id: ${duplicate.id ?? "unknown"}). Pass allowDuplicate: true only if you intentionally want a duplicate entry.`,
      );
    }
  }

  const payload = {
    organizationId: opts.organizationId ?? null,
    collectionIds: opts.collectionIds ?? null,
    folderId: opts.folderId ?? null,
    type: 2,
    name: cleanName,
    notes: fileContent,
    favorite: false,
    secureNote: { type: 0 },
  };
  const encoded = encodeBwPayload(payload);
  const args = ["create", "item"];
  if (opts.organizationId) {
    args.push("--organizationid", notFlag(opts.organizationId, "organizationId"));
  }
  const created = await runBwJson<BwItemRaw>(cli, args, { input: encoded, env });
  const createdId = created.id ?? "";
  if (!createdId) {
    throw new ToolError("Bitwarden CLI did not return an item id after creating the Secure Note.");
  }

  const verifiedItem = await runBwJson<BwItemRaw>(cli, ["get", "item", createdId], { env });
  if (verifiedItem.type !== 2 || verifiedItem.notes !== fileContent) {
    throw new ToolError(
      `Verification failed for Bitwarden Secure Note "${createdId}": stored note content did not match the imported file.`,
    );
  }

  return {
    id: createdId,
    name: verifiedItem.name ?? created.name ?? cleanName,
    type: "secure_note",
    folderId: verifiedItem.folderId ?? created.folderId ?? null,
    organizationId: verifiedItem.organizationId ?? created.organizationId ?? null,
    sourcePath: safePath,
    verified: true,
    creationDate: verifiedItem.creationDate ?? created.creationDate ?? null,
    revisionDate: verifiedItem.revisionDate ?? created.revisionDate ?? null,
  };
}
