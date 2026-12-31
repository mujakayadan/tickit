// GENERATED from packages/core/blind-secrets.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { type ResolvedBinary, resolveBinary } from "./cli.ts";
import { opsHome } from "./config.ts";
import { checkPath, isWithinRoot } from "./paths.ts";
import { redact } from "./redact.ts";
import { notFlag, ToolError } from "./schema-helpers.ts";

export const BITWARDEN_FIELD_PATTERN =
  "^(?:password|username|totp|notes|custom:[^\\u0000-\\u001f\\u007f]{1,200})$";

export type ParsedBitwardenField =
  | { kind: "password" | "username" | "totp" | "notes"; label: string }
  | { kind: "custom"; fieldName: string; label: string };

export interface BwSecretItem {
  id?: string | null;
  name?: string | null;
  folderId?: string | null;
  organizationId?: string | null;
  notes?: string | null;
  login?: {
    username?: string | null;
    password?: string | null;
    totp?: string | null;
  } | null;
  fields?: ReadonlyArray<{
    name?: string | null;
    value?: string | null;
  }> | null;
}

export const BITWARDEN_LOCKED_MESSAGE =
  "Bitwarden vault is locked (no active session in ~/.ops/bitwarden.session or BW_SESSION). Run `ops bitwarden unlock` in your terminal (writes ~/.ops/bitwarden.session at mode 0600 and takes effect immediately with no restart), then retry.";

const ENV_FILE_NAME_RE = /^(?:\.env(?:\.[A-Za-z0-9._-]+)?|[A-Za-z0-9._-]+\.env)$/;
const ENV_LINE_RE = /^([ \t]*(?:export[ \t]+)?)([A-Za-z_][A-Za-z0-9_]*)([ \t]*=(.*))$/;
const SAFE_UNQUOTED_ENV_VALUE_RE = /^[A-Za-z0-9_./:@+~-]+$/;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Parses a Bitwarden field selector (`password`, `username`, `totp`, `notes`, or `custom:<fieldName>`). */
export function parseBitwardenFieldSelector(
  selector: string,
  options: { allowTotp?: boolean | undefined } = {},
): ParsedBitwardenField {
  const allowTotp = options.allowTotp ?? false;
  if (
    selector === "password" ||
    selector === "username" ||
    selector === "notes" ||
    (allowTotp && selector === "totp")
  ) {
    return { kind: selector, label: selector };
  }
  if (selector.startsWith("custom:")) {
    const fieldName = selector.slice("custom:".length).trim();
    if (!fieldName || hasControlChars(fieldName)) {
      throw new ToolError(
        'Invalid bitwardenField: "custom:<fieldName>" requires a non-empty custom field name.',
      );
    }
    return { kind: "custom", fieldName, label: `custom:${fieldName}` };
  }
  const allowed = allowTotp
    ? '"password", "username", "totp", "notes", or "custom:<fieldName>"'
    : '"password", "username", "notes", or "custom:<fieldName>"';
  throw new ToolError(`Invalid bitwardenField: must be ${allowed}.`);
}

export function resolveOpsHomeForEnv(env: NodeJS.ProcessEnv = process.env): string {
  if (env.OPS_HOME?.trim()) return env.OPS_HOME.trim();
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (home) return join(home, ".ops");
  return opsHome();
}

export function resolveBitwardenSessionToken(env: NodeJS.ProcessEnv = process.env): string {
  const sessionPath = join(resolveOpsHomeForEnv(env), "bitwarden.session");
  if (existsSync(sessionPath)) {
    try {
      const raw = readFileSync(sessionPath, "utf8").trim();
      if (raw) return raw;
    } catch {
      // Fall back to BW_SESSION in env when session file is unreadable.
    }
  }
  const fromEnv = env.BW_SESSION?.trim();
  if (fromEnv) return fromEnv;
  throw new ToolError(BITWARDEN_LOCKED_MESSAGE);
}

function unwrapShimTarget(shimPath: string): string | null {
  try {
    const text = readFileSync(shimPath, "utf8");
    const anchored = text.match(/(?:%~dp0|%dp0%|\$basedir)[\\/]([^"'\s;%$]+?\.[cm]?[jt]s)\b/);
    const loose = text.match(/node_modules[\\/][^"'\s$;]+?\.[cm]?[jt]s/);
    const absolute = text.match(/["']((?:[A-Za-z]:[\\/]|\/)[^"'\r\n]+?\.[cm]?[jt]s)["']/);
    for (const rel of [anchored?.[1], loose?.[0], absolute?.[1]]) {
      if (!rel) continue;
      const target = resolve(dirname(shimPath), rel);
      if (existsSync(target)) return target;
    }
  } catch {
    return null;
  }
  return null;
}

function pathPresent(candidate: string): boolean {
  try {
    return !lstatSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function findBwInDirs(dirs: readonly string[], env: NodeJS.ProcessEnv): ResolvedBinary | undefined {
  const isWin = process.platform === "win32";
  const fileNames = isWin
    ? [
        ...(env.PATHEXT || process.env.PATHEXT || ".EXE;.CMD;.BAT")
          .toLowerCase()
          .split(";")
          .filter(Boolean)
          .map((ext) => `bw${ext}`),
        "bw.ps1",
      ]
    : ["bw"];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of fileNames) {
      const full = join(dir, name);
      if (!pathPresent(full)) continue;
      const lower = full.toLowerCase();
      if (lower.endsWith(".cmd") || lower.endsWith(".bat") || lower.endsWith(".ps1")) {
        const target = unwrapShimTarget(full);
        if (target) return { command: process.execPath, prefixArgs: [target] };
        continue;
      }
      return { command: full, prefixArgs: [] };
    }
  }
  return undefined;
}

function windowsBitwardenDirs(env: NodeJS.ProcessEnv): string[] {
  if (process.platform !== "win32") return [];
  const dirs: string[] = [];
  const localAppData = env.LOCALAPPDATA || process.env.LOCALAPPDATA;
  if (localAppData) {
    dirs.push(join(localAppData, "Microsoft", "WinGet", "Links"));
    const packagesDir = join(localAppData, "Microsoft", "WinGet", "Packages");
    if (existsSync(packagesDir)) {
      try {
        for (const entry of readdirSync(packagesDir)) {
          if (entry.toLowerCase().startsWith("bitwarden.cli_")) {
            dirs.push(join(packagesDir, entry));
          }
        }
      } catch {
        // Ignore unreadable WinGet package dir.
      }
    }
    dirs.push(join(localAppData, "Programs", "Bitwarden CLI"));
  }
  const appData = env.APPDATA || process.env.APPDATA;
  if (appData) dirs.push(join(appData, "npm"));
  for (const pf of [
    env.ProgramFiles || process.env.ProgramFiles,
    env["ProgramFiles(x86)"] || process.env["ProgramFiles(x86)"],
  ]) {
    if (pf) dirs.push(join(pf, "Bitwarden CLI"));
  }
  return dirs;
}

export function resolveBwBinary(env: NodeJS.ProcessEnv = process.env): ResolvedBinary {
  const pathVal = env.PATH ?? env.Path ?? "";
  const envDirs = [
    join(resolveOpsHomeForEnv(env), "tools", "node_modules", ".bin"),
    ...pathVal.split(delimiter).filter(Boolean),
  ];
  const fromEnv = findBwInDirs(envDirs, env);
  if (fromEnv) return fromEnv;

  if (env === process.env) {
    try {
      const resolved = resolveBinary("bw");
      if (pathPresent(resolved.command)) return resolved;
    } catch {
      // Fall through to Windows AppData/WinGet directories.
    }
  }

  const fromWin = findBwInDirs(windowsBitwardenDirs(env), env);
  if (fromWin) return fromWin;

  throw new ToolError(
    'Required CLI "bw" (Bitwarden CLI) was not found. Run `ops setup ops-bitwarden` (or install `@bitwarden/cli` / `Bitwarden.CLI`) and unlock via `ops bitwarden unlock`.',
  );
}

function runBwInMemory(
  args: readonly string[],
  session: string,
  options: {
    env?: NodeJS.ProcessEnv | undefined;
    stdin?: string | undefined;
    label?: string | undefined;
    timeoutMs?: number | undefined;
  } = {},
): Promise<BwSecretItem> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const { command, prefixArgs } = resolveBwBinary(env);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...prefixArgs, "--nointeraction", ...args], {
      env: { ...env, NO_COLOR: "1", BW_SESSION: session },
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let prompted = false;
    let promptWindow = "";

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // Process already exited.
      }
    }, timeoutMs);

    const onData = (chunk: Buffer, stream: "stdout" | "stderr") => {
      const text = chunk.toString("utf8");
      if (stream === "stdout") stdout += text;
      else stderr += text;
      if (!prompted && promptWindow.length < 4096) {
        promptWindow = (promptWindow + text).slice(-2048);
        if (/Master password:|Email address:/i.test(promptWindow)) {
          prompted = true;
          try {
            child.kill();
          } catch {
            // Process already exited.
          }
        }
      }
    };

    child.stdout.on("data", (d: Buffer) => onData(d, "stdout"));
    child.stderr.on("data", (d: Buffer) => onData(d, "stderr"));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(
        new ToolError(
          `Failed to execute Bitwarden CLI: ${redact(err instanceof Error ? err.message : String(err))}`,
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (prompted) {
        reject(new ToolError(BITWARDEN_LOCKED_MESSAGE));
        return;
      }
      if (timedOut) {
        reject(new ToolError(`Bitwarden CLI timed out after ${String(timeoutMs)}ms.`));
        return;
      }
      if (code !== 0) {
        const probe = `${stderr}\n${stdout}`;
        if (/vault is locked|session key is invalid/i.test(probe)) {
          reject(new ToolError(BITWARDEN_LOCKED_MESSAGE));
          return;
        }
        if (/not logged in|unauthenticated/i.test(probe)) {
          reject(
            new ToolError(
              "Bitwarden CLI is not logged in. Run `bw login` and `ops bitwarden unlock` in your terminal, then retry.",
            ),
          );
          return;
        }
        if (/more than one result/i.test(probe)) {
          reject(
            new ToolError(
              "Multiple Bitwarden items matched that identifier. Pass the exact item UUID from bitwarden_search_items.",
            ),
          );
          return;
        }
        if (/not found/i.test(probe)) {
          reject(
            new ToolError(
              options.label
                ? `Bitwarden item "${options.label}" was not found.`
                : "Bitwarden object was not found.",
            ),
          );
          return;
        }
        reject(
          new ToolError(
            `Bitwarden CLI failed (exit code ${String(code)}). Run \`ops bitwarden unlock\` in your terminal and verify the item metadata.`,
          ),
        );
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new ToolError("Bitwarden CLI did not return a valid item object."));
          return;
        }
        resolvePromise(parsed as BwSecretItem);
      } catch {
        reject(new ToolError("Bitwarden CLI did not return valid JSON for the requested item."));
      }
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });
}

export function validateBitwardenItemId(rawItemId: string): string {
  const itemId = notFlag(rawItemId.trim(), "bitwardenItemId");
  if (!itemId || hasControlChars(itemId)) {
    throw new ToolError("Invalid bitwardenItemId.");
  }
  return itemId;
}

export function fetchBitwardenItemInMemory(
  itemId: string,
  session: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 60_000,
): Promise<BwSecretItem> {
  return runBwInMemory(["get", "item", itemId], session, {
    env,
    label: itemId,
    timeoutMs,
  });
}

export async function createBitwardenLoginInMemory(
  input: {
    name: string;
    password: string;
    username?: string | undefined;
    uris?: readonly string[] | undefined;
    folderId?: string | undefined;
    organizationId?: string | undefined;
  },
  session: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 60_000,
): Promise<{
  id: string;
  name: string;
  folderId: string | null;
  organizationId: string | null;
}> {
  const payload = {
    organizationId: input.organizationId ?? null,
    collectionIds: null,
    folderId: input.folderId ?? null,
    type: 1,
    name: input.name,
    notes: null,
    favorite: false,
    login: {
      uris: (input.uris ?? []).map((uri) => ({ match: null, uri })),
      username: input.username ?? null,
      password: input.password,
      totp: null,
    },
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const args = ["create", "item"];
  if (input.organizationId) {
    args.push("--organizationid", notFlag(input.organizationId, "organizationId"));
  }
  const created = await runBwInMemory(args, session, {
    env,
    stdin: encoded,
    timeoutMs,
  });
  return {
    id: created.id ?? "",
    name: created.name ?? input.name,
    folderId: created.folderId ?? null,
    organizationId: created.organizationId ?? null,
  };
}

export function extractBitwardenSecretField(
  item: BwSecretItem,
  itemId: string,
  field: ParsedBitwardenField,
): string {
  let raw: string | null | undefined;
  switch (field.kind) {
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
    case "custom": {
      const match = (item.fields ?? []).find((f) => f?.name === field.fieldName);
      if (!match) {
        throw new ToolError(
          `Custom field "${field.fieldName}" was not found on Bitwarden item "${itemId}".`,
        );
      }
      raw = match.value;
      break;
    }
    default: {
      const unreachable: never = field;
      throw new Error(`Unhandled Bitwarden field selector: ${String(unreachable)}`);
    }
  }
  if (typeof raw !== "string" || raw.length === 0) {
    throw new ToolError(
      `Bitwarden item "${itemId}" has an empty or missing "${field.label}" value.`,
    );
  }
  if (raw.indexOf("\u0000") !== -1) {
    throw new ToolError(
      `Bitwarden item "${itemId}" field "${field.label}" contains a NUL byte and cannot be used as a secret.`,
    );
  }
  return raw;
}

/** Validates that `targetPath` is a regular non-symlink `.env` file outside `~/.ops/` and within `allowedRoots`. */
export function assertBlindEnvFilePath(
  targetPath: string,
  allowedRoots: string[] | undefined,
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { mustExist?: boolean | undefined } = {},
): string {
  const safe = checkPath(targetPath, allowedRoots, providerId);
  const name = basename(safe);
  if (!ENV_FILE_NAME_RE.test(name)) {
    throw new ToolError(
      `Env file path must be named .env, .env.<suffix>, or <name>.env (got "${name}").`,
    );
  }
  const opsDir = resolve(resolveOpsHomeForEnv(env));
  const realOpsDir = existsSync(opsDir) ? realpathSync(opsDir) : opsDir;
  const parent = dirname(safe);
  let parentIsDir = false;
  try {
    parentIsDir = statSync(parent).isDirectory();
  } catch {
    parentIsDir = false;
  }
  if (!parentIsDir) {
    throw new ToolError(`Target directory "${parent}" does not exist.`);
  }
  const realParent = realpathSync(parent);
  const realCandidate = join(realParent, name);
  if (isWithinRoot(safe, opsDir) || isWithinRoot(realCandidate, realOpsDir)) {
    throw new ToolError("Refusing to read or write .env files inside ~/.ops/.");
  }
  try {
    const stat = lstatSync(safe);
    if (stat.isSymbolicLink()) {
      throw new ToolError(`Refusing to follow symlink "${safe}".`);
    }
    if (stat.isDirectory()) {
      throw new ToolError(`Path "${safe}" is a directory.`);
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (options.mustExist) {
        throw new ToolError(`Env file "${safe}" does not exist.`);
      }
      return safe;
    }
    throw new ToolError(
      `Cannot inspect path "${safe}": ${redact(err instanceof Error ? err.message : String(err))}`,
    );
  }
  return safe;
}

function unescapeDoubleQuotedEnv(inner: string): string {
  let out = "";
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i] ?? "";
    if (ch !== "\\" || i + 1 >= inner.length) {
      out += ch;
      continue;
    }
    const next = inner[i + 1] ?? "";
    i += 1;
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case '"':
      case "\\":
      case "$":
        out += next;
        break;
      default:
        out += `\\${next}`;
        break;
    }
  }
  return out;
}

function parseEnvScalar(rawVal: string): string {
  const trimmed = rawVal.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('"') && trimmed.length >= 2) {
    let endIdx = -1;
    for (let i = 1; i < trimmed.length; i += 1) {
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        i += 1;
        continue;
      }
      if (trimmed[i] === '"') {
        endIdx = i;
        break;
      }
    }
    if (endIdx !== -1) {
      return unescapeDoubleQuotedEnv(trimmed.slice(1, endIdx));
    }
  }
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

/** Parses `.env` content into a key/value map in memory without logging values. */
export function parseBlindEnvContent(content: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = ENV_LINE_RE.exec(line);
    if (!match?.[2]) continue;
    const key = match[2];
    const rawVal = match[4] ?? "";
    out.set(key, parseEnvScalar(rawVal));
  }
  return out;
}

/** Reads only the explicitly requested non-empty keys from a local `.env` file in memory. */
export function readBlindEnvValues(
  filePath: string,
  keys: readonly string[],
  allowedRoots: string[] | undefined,
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): Map<string, string> {
  const safePath = assertBlindEnvFilePath(filePath, allowedRoots, providerId, env, {
    mustExist: true,
  });
  const parsed = parseBlindEnvContent(readFileSync(safePath, "utf8"));
  const selected = new Map<string, string>();
  for (const key of keys) {
    const val = parsed.get(key);
    if (val === undefined || val.length === 0) {
      throw new ToolError(`Key "${key}" is missing or empty in "${safePath}".`);
    }
    if (val.indexOf("\u0000") !== -1) {
      throw new ToolError(`Key "${key}" in "${safePath}" contains an invalid NUL byte.`);
    }
    selected.set(key, val);
  }
  return selected;
}

function formatEnvValue(value: string): string {
  if (SAFE_UNQUOTED_ENV_VALUE_RE.test(value)) return value;
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\$/g, "\\$")
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

function mergeBlindEnvContent(
  existing: string | null,
  updates: ReadonlyMap<string, string>,
): { content: string; updatedKeys: string[]; createdKeys: string[] } {
  const eol = existing?.includes("\r\n") ? "\r\n" : "\n";
  const lines = existing !== null ? existing.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const updatedSet = new Set<string>();
  const nextLines = lines.map((line) => {
    const match = ENV_LINE_RE.exec(line);
    if (!match?.[2]) return line;
    const prefix = match[1] ?? "";
    const key = match[2];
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

/** Atomically merges secret updates into a `0o600` `.env` file without returning secret values. */
export function writeBlindEnvUpdates(
  filePath: string,
  updates: ReadonlyMap<string, string>,
  allowedRoots: string[] | undefined,
  providerId: string,
  env: NodeJS.ProcessEnv = process.env,
): {
  path: string;
  keysWritten: string[];
  updatedCount: number;
  createdCount: number;
} {
  const safePath = assertBlindEnvFilePath(filePath, allowedRoots, providerId, env);
  const existing = existsSync(safePath) ? readFileSync(safePath, "utf8") : null;
  const merged = mergeBlindEnvContent(existing, updates);
  const tmpPath = join(
    dirname(safePath),
    `.env.tmp.${process.pid}.${Date.now()}.${randomInt(1_000_000)}`,
  );
  try {
    writeFileSync(tmpPath, merged.content, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Windows ACLs govern user profile ownership.
    }
    renameSync(tmpPath, safePath);
    try {
      chmodSync(safePath, 0o600);
    } catch {
      // Windows ACLs govern user profile ownership.
    }
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors on temp file.
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ToolError(
      `Failed to write "${safePath}": ${maskSecretsInText(rawMsg, [...updates.values()])}`,
    );
  }

  return {
    path: safePath,
    keysWritten: [...updates.keys()],
    updatedCount: merged.updatedKeys.length,
    createdCount: merged.createdKeys.length,
  };
}

/** Redacts any known secret values (and their trimmed variants) plus standard secret patterns from error text. */
export function maskSecretsInText(rawText: string, secrets: readonly string[]): string {
  let masked = rawText;
  for (const secret of secrets) {
    if (!secret) continue;
    masked = masked.split(secret).join("[REDACTED]");
    const trimmed = secret.trim();
    if (trimmed.length > 0 && trimmed !== secret) {
      masked = masked.split(trimmed).join("[REDACTED]");
    }
  }
  return redact(masked);
}
