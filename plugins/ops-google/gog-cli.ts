import { spawn } from "node:child_process";
import { lstat, readdir } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { delimiter, join } from "node:path";
import { tryParseJson } from "./lib/core/cli.ts";
import { loadConfig, tierCredentials, toolsDir } from "./lib/core/config.ts";
import { redact } from "./lib/core/redact.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";
import type { Cli, Config, JsonObject, Tier, ToolContext } from "./lib/core/types.ts";

const MAX_BINARY_CACHE_ENTRIES = 16;
const resolvedGogCache = new Map<string, string>();

export const POSIX_STANDARD_BIN_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/home/linuxbrew/.linuxbrew/bin",
] as const;

/** Rewrite upstream gog CLI auth remediation hints in error output to `ops google login`. */
export function normalizeGogRemediation(message: string): string {
  return message.replace(/\bgog(?:\.exe|\.cmd)?\s+auth\s+add\b/gi, "ops google login");
}

async function filePresent(filePath: string): Promise<boolean> {
  try {
    const st = await lstat(filePath);
    return st.isFile() || st.isSymbolicLink();
  } catch {
    return false;
  }
}

function binaryNames(osPlatform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (osPlatform !== "win32") return ["gog"];
  const rawExts = (env.PATHEXT || ".EXE;.CMD;.BAT").toLowerCase().split(";").filter(Boolean);
  const names = new Set<string>(["gog.exe"]);
  for (const ext of rawExts) {
    if (ext === ".exe") names.add(`gog${ext}`);
  }
  return [...names];
}

function pathDelimiterFor(osPlatform: NodeJS.Platform): string {
  return osPlatform === "win32" ? ";" : ":";
}

function splitEnvPath(rawPath: string | undefined, osPlatform: NodeJS.Platform): string[] {
  if (!rawPath) return [];
  const sep = rawPath.includes(pathDelimiterFor(osPlatform))
    ? pathDelimiterFor(osPlatform)
    : delimiter;
  return rawPath
    .split(sep)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function wingetGogDirs(localAppData: string): Promise<string[]> {
  const dirs: string[] = [join(localAppData, "Microsoft", "WinGet", "Links")];
  const packagesRoot = join(localAppData, "Microsoft", "WinGet", "Packages");
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(packagesRoot, { withFileTypes: true });
  } catch {
    return dirs;
  }

  const matched = entries
    .filter((entry) => entry.isDirectory() && /gog/i.test(entry.name))
    .sort((a, b) => {
      const aExact = /^steipete\.gogcli/i.test(a.name) ? 0 : 1;
      const bExact = /^steipete\.gogcli/i.test(b.name) ? 0 : 1;
      return aExact - bExact || a.name.localeCompare(b.name);
    });

  for (const pkg of matched) {
    const pkgDir = join(packagesRoot, pkg.name);
    dirs.push(pkgDir);
    try {
      const subEntries = await readdir(pkgDir, { withFileTypes: true });
      for (const sub of subEntries) {
        if (sub.isDirectory()) dirs.push(join(pkgDir, sub.name));
      }
    } catch {
      // Unreadable package subdirectory.
    }
  }
  return dirs;
}

function cacheKeyFor(env: NodeJS.ProcessEnv, osPlatform: NodeJS.Platform): string {
  return [
    osPlatform,
    env.PATH ?? env.Path ?? "",
    env.LOCALAPPDATA ?? "",
    env.USERPROFILE ?? "",
    env.HOME ?? "",
    env.GOPATH ?? "",
  ].join("\0");
}

function storeCachedGog(key: string, resolvedPath: string): void {
  if (resolvedGogCache.size >= MAX_BINARY_CACHE_ENTRIES) {
    const oldest = resolvedGogCache.keys().next().value;
    if (oldest !== undefined) resolvedGogCache.delete(oldest);
  }
  resolvedGogCache.set(key, resolvedPath);
}

/**
 * Resolve the `gog` executable across `PATH` and standard Windows/macOS/Linux install locations
 * (`LOCALAPPDATA\\Microsoft\\WinGet\\Packages`, `USERPROFILE\\go\\bin`, `/opt/homebrew/bin`,
 * `/usr/local/bin`) when a stripped MCP environment omits user installer directories from `PATH`.
 */
export async function resolveGogBinary(
  env: NodeJS.ProcessEnv = process.env,
  osPlatform: NodeJS.Platform = platform(),
): Promise<string | null> {
  const key = cacheKeyFor(env, osPlatform);
  const cached = resolvedGogCache.get(key);
  if (cached && (await filePresent(cached))) {
    return cached;
  }
  if (cached) {
    resolvedGogCache.delete(key);
  }

  const candidateDirs: string[] = [];
  const seenDirs = new Set<string>();
  const pushDir = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed || seenDirs.has(trimmed)) return;
    seenDirs.add(trimmed);
    candidateDirs.push(trimmed);
  };

  if (env === process.env) {
    pushDir(join(toolsDir(), "node_modules", ".bin"));
  }
  for (const dir of splitEnvPath(env.PATH ?? env.Path, osPlatform)) {
    pushDir(dir);
  }

  const home =
    env.USERPROFILE?.trim() || env.HOME?.trim() || (env === process.env ? homedir() : "");
  const goPath = env.GOPATH?.trim();

  if (osPlatform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim() || (home ? join(home, "AppData", "Local") : "");
    if (localAppData) {
      for (const dir of await wingetGogDirs(localAppData)) {
        pushDir(dir);
      }
      pushDir(join(localAppData, "Programs", "gog"));
      pushDir(join(localAppData, "Programs", "gogcli"));
    }
    if (goPath) pushDir(join(goPath, "bin"));
    if (home) pushDir(join(home, "go", "bin"));
    if (env.ProgramFiles?.trim()) pushDir(join(env.ProgramFiles.trim(), "gog"));
  } else {
    for (const dir of POSIX_STANDARD_BIN_DIRS) {
      pushDir(dir);
    }
    if (goPath) pushDir(join(goPath, "bin"));
    if (home) {
      pushDir(join(home, "go", "bin"));
      pushDir(join(home, ".local", "bin"));
    }
    pushDir("/usr/bin");
  }

  const names = binaryNames(osPlatform, env);
  for (const dir of candidateDirs) {
    for (const fileName of names) {
      const candidate = join(dir, fileName);
      if (await filePresent(candidate)) {
        storeCachedGog(key, candidate);
        return candidate;
      }
    }
  }
  return null;
}

export interface GogRunContext {
  cli: Cli;
  tier?: Tier | undefined;
  cfg?: Config | undefined;
}

async function spawnResolvedGog(
  command: string,
  args: string[],
  ctx: GogRunContext,
  env: NodeJS.ProcessEnv,
): Promise<JsonObject | JsonObject[]> {
  const cfg = ctx.cfg ?? loadConfig();
  const tier = ctx.tier ?? "read";
  const creds = tierCredentials("google", tier, cfg);
  const timeoutMs = cfg.execution?.timeoutMs ?? 120_000;
  const fullArgs = [...creds.args, "--no-input", "--json", ...args];
  const mergedEnv: NodeJS.ProcessEnv = {
    ...env,
    NO_COLOR: "1",
    ...creds.env,
  };

  const result = await new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  }>((resolvePromise, reject) => {
    const child = spawn(command, fullArgs, {
      env: mergedEnv,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, timedOut });
    });
  });

  if (result.timedOut) {
    throw new ToolError(`gog timed out after ${timeoutMs}ms`);
  }
  if (result.code !== 0) {
    const rawDetail = redact((result.stderr || result.stdout || "").trim()).slice(0, 2000);
    const detail = normalizeGogRemediation(rawDetail);
    throw new ToolError(`gog exited with code ${result.code}: ${detail}`);
  }
  const parsed = tryParseJson(result.stdout);
  if (parsed === undefined) {
    throw new ToolError("gog did not return JSON");
  }
  return parsed as JsonObject | JsonObject[];
}

export async function runGog(
  ctx: GogRunContext | ToolContext,
  args: string[],
  readonly = false,
  options: { env?: NodeJS.ProcessEnv | undefined; osPlatform?: NodeJS.Platform | undefined } = {},
): Promise<JsonObject | JsonObject[]> {
  const fullArgs = [...(readonly ? ["--readonly"] : []), ...args];
  try {
    return await ctx.cli<JsonObject | JsonObject[]>(fullArgs, { parse: "json" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Required CLI "gog" was not found/i.test(msg)) {
      const env = options.env ?? process.env;
      const resolved = await resolveGogBinary(env, options.osPlatform);
      if (!resolved) {
        throw new ToolError(
          'Required CLI "gog" was not found on PATH or standard install locations. Run `ops setup ops-google --yes` to install it.',
        );
      }
      return spawnResolvedGog(resolved, fullArgs, ctx, env);
    }
    const normalized = normalizeGogRemediation(msg);
    if (normalized !== msg) {
      throw new ToolError(normalized);
    }
    throw err;
  }
}
