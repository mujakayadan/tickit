// GENERATED from packages/core/cli.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { toolsDir } from "./config.ts";
import type { AbortPattern } from "./types.ts";

const IS_WINDOWS = process.platform === "win32";
const SHIM_EXTENSIONS = [".cmd", ".bat", ".ps1"];
/** Only scan this many leading output characters for abort patterns (prompts appear first). */
const ABORT_SCAN_CHARS = 8192;
/** Sliding window kept for multi-chunk prompt matching. */
const ABORT_WINDOW_CHARS = 4096;
const ABORT_KILL_GRACE_MS = 2000;

export interface ResolvedBinary {
  command: string;
  prefixArgs: string[];
}

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Abort-pattern message when the child was killed for an interactive hang. */
  abortMessage?: string;
}

export interface RunOptions {
  env?: Record<string, string>;
  timeoutMs?: number;
  input?: string | undefined;
  cwd?: string | undefined;
  /** Kill the child as soon as early stdout/stderr matches; sets `abortMessage`. */
  abortPatterns?: AbortPattern[];
}

const resolved = new Map<string, ResolvedBinary>();

function candidates(name: string): string[] {
  if (!IS_WINDOWS) return [name];
  const exts = (process.env.PATHEXT || ".EXE;.CMD;.BAT").toLowerCase().split(";").filter(Boolean);
  return [...exts.map((e) => name + e), `${name}.ps1`];
}

/** Locate a package-manager shim's JS or TS entry point so it can run under node without a shell. */
function shimTarget(shimPath: string): string | null {
  const text = readFileSync(shimPath, "utf8");
  // pnpm/npm shims launch `<shim dir>/<path>.{js,ts}`, or an absolute path when linked via `pnpm link --global <dir>`.
  const anchored = text.match(/(?:%~dp0|%dp0%|\$basedir)[\\/]([^"'\s;%$]+?\.[cm]?[jt]s)\b/);
  const loose = text.match(/node_modules[\\/][^"'\s$;]+?\.[cm]?[jt]s/);
  const absolute = text.match(/["']((?:[A-Za-z]:[\\/]|\/)[^"'\r\n]+?\.[cm]?[jt]s)["']/);
  for (const rel of [anchored?.[1], loose?.[0], absolute?.[1]]) {
    if (!rel) continue;
    const target = resolve(dirname(shimPath), rel);
    if (existsSync(target)) return target;
  }
  return null;
}

/** `existsSync` follows links, and Windows app execution aliases (winget.exe) can't be followed. */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function findIn(dirs: string[], name: string): ResolvedBinary | undefined {
  for (const dir of dirs) {
    for (const file of candidates(name)) {
      const full = join(dir, file);
      if (!present(full)) continue;
      const lower = full.toLowerCase();
      if (SHIM_EXTENSIONS.some((e) => lower.endsWith(e))) {
        const target = shimTarget(full);
        if (target) return { command: process.execPath, prefixArgs: [target] };
        continue;
      }
      return { command: full, prefixArgs: [] };
    }
  }
  return undefined;
}

const ENVIRONMENT_KEYS = [
  "HKCU\\Environment",
  "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
];

/** Misses re-read the registry at most this often, so a missing CLI doesn't spawn reg.exe per call. */
const REGISTRY_TTL_MS = 30000;
let registryCache: { dirs: string[]; at: number } | undefined;

/** The user and machine PATH as stored now, which includes installs made after this process started. */
function registryPath(): string[] {
  if (registryCache && Date.now() - registryCache.at < REGISTRY_TTL_MS) return registryCache.dirs;
  const dirs: string[] = [];
  for (const key of ENVIRONMENT_KEYS) {
    try {
      const reg = join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
      const out = execFileSync(reg, ["query", key, "/v", "Path"], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const value = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(out)?.[1] ?? "";
      const expanded = value.replace(/%([^%]+)%/g, (m, v: string) => process.env[v] ?? m);
      dirs.push(...expanded.split(";").filter(Boolean));
    } catch {
      // Key or value missing.
    }
  }
  registryCache = { dirs, at: Date.now() };
  return dirs;
}

/** Program Files folders of Windows installers that don't add their binaries to PATH. */
const WINDOWS_INSTALL_DIRS: Record<string, string[]> = { dot: ["Graphviz\\bin"] };

function windowsInstallDirs(name: string): string[] {
  const roots = [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]].filter(
    (r): r is string => Boolean(r),
  );
  return (WINDOWS_INSTALL_DIRS[name] ?? []).flatMap((dir) => roots.map((root) => join(root, dir)));
}

/**
 * Resolve a binary from the suite's tools directory, then PATH, then on Windows the PATH stored in
 * the registry and the install folders of installers that skip PATH. Commands never go through a
 * shell, so .cmd/.ps1 shims are unwrapped into `node <entry>`.
 */
export function resolveBinary(name: string): ResolvedBinary {
  const cached = resolved.get(name);
  if (cached) return cached;
  const searched = [
    join(toolsDir(), "node_modules", ".bin"),
    ...(process.env.PATH || "").split(delimiter).filter(Boolean),
  ];
  const result =
    findIn(searched, name) ??
    (IS_WINDOWS
      ? findIn(
          [...registryPath().filter((d) => !searched.includes(d)), ...windowsInstallDirs(name)],
          name,
        )
      : undefined);
  if (result) {
    resolved.set(name, result);
    return result;
  }
  throw new Error(`Required CLI "${name}" was not found. Run \`ops setup\` to install it.`);
}

function killTree(child: ReturnType<typeof spawn>): void {
  try {
    child.kill();
  } catch {
    /* already exited */
  }
  if (IS_WINDOWS && child.pid) {
    try {
      const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
      execFileSync(taskkill, ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      /* process already gone */
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already exited */
    }
  }
}

/** Run a CLI with an argv array (no shell interpolation). Never rejects for non-zero exit codes. */
export function runCommand(
  bin: string,
  args: string[],
  { env = {}, timeoutMs = 120000, input, cwd, abortPatterns }: RunOptions = {},
): Promise<CommandResult> {
  const { command, prefixArgs } = resolveBinary(bin);
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...prefixArgs, ...args], {
      env: { ...process.env, ...env },
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let abortMessage: string | undefined;
    let scanned = 0;
    let window = "";
    let abortArmed = Boolean(abortPatterns?.length);
    let escalate: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    const finishKill = (message: string) => {
      if (abortMessage) return;
      abortMessage = message;
      abortArmed = false;
      child.kill();
      escalate = setTimeout(() => killTree(child), ABORT_KILL_GRACE_MS);
    };

    const onChunk = (d: Buffer, stream: "stdout" | "stderr") => {
      const text = d.toString();
      if (stream === "stdout") stdout += text;
      else stderr += text;
      if (!abortArmed || !abortPatterns?.length) return;
      const room = ABORT_SCAN_CHARS - scanned;
      if (room <= 0) {
        abortArmed = false;
        return;
      }
      const slice = text.length > room ? text.slice(0, room) : text;
      scanned += text.length;
      if (scanned >= ABORT_SCAN_CHARS) abortArmed = false;
      window = (window + slice).slice(-ABORT_WINDOW_CHARS);
      for (const pattern of abortPatterns) {
        pattern.re.lastIndex = 0;
        if (pattern.re.test(window)) {
          finishKill(pattern.message);
          return;
        }
      }
    };

    child.stdout.on("data", (d: Buffer) => onChunk(d, "stdout"));
    child.stderr.on("data", (d: Buffer) => onChunk(d, "stderr"));
    child.on("error", (err) => {
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      resolvePromise(
        abortMessage === undefined
          ? { code, stdout, stderr, timedOut }
          : { code, stdout, stderr, timedOut, abortMessage },
      );
    });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

export function tryParseJson(text: unknown): unknown {
  const trimmed = typeof text === "string" ? text.trim() : "";
  if (!trimmed || !/^[[{]/.test(trimmed)) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}
