#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveBinary } from "../packages/core/cli.ts";
import {
  configPath,
  loadConfig,
  privilegedEnabled,
  tierCredentials,
} from "../packages/core/config.ts";
import { makeContext } from "../packages/core/mcp-server.ts";
import {
  SERVE_ORIGIN,
  SERVE_TOKEN_ENV,
  type ServeHealth,
  serveHealth,
  serveTokenPath,
  suitePlugins,
} from "../packages/core/suite.ts";
import type { Config, Provider, ServerTier } from "../packages/core/types.ts";
import { getYouTubeAuthStatus } from "../plugins/ops-google/youtube-auth.ts";
import { resolveInhouseToken } from "../plugins/ops-inhouse/client.ts";
import { formatDuration } from "../plugins/ops-inhouse/login.ts";
import { investigationProbe } from "./investigation.ts";
import { PLUGINS_DIR, providerPlugins, REPO_ROOT } from "./lib.ts";
import { ensureServer, type HubListener, hubListenerPid } from "./serve-client.ts";

const USAGE = `Usage: ops doctor [--dir <compiled-dir> | --investigation control|github] [--json]\n  --investigation <route>  only test authenticated discovery and a bounded read through this worker

Checks the runtime, litemcp, the read hub, the config, optional compiled bundles, and per
provider its CLIs, toolchain and sign-in for each credential tier. Every failure has a fix.
  --dir <path>  also run \`litemcp doctor --dir <path>\` on a compiled bundle directory
  --json        machine-readable output: { ok, rows: [{ area, check, status, detail, fix? }] }`;

export type Status = "OK" | "WARN" | "FAIL";
export interface Row {
  area: string;
  check: string;
  status: Status;
  detail: string;
  fix?: string;
}

const TIERS: ServerTier[] = ["read", "write"];
/** Sign-in and toolchain probes; a CLI waiting for input fails the check instead of stalling. */
const PROBE_TIMEOUT_MS = 20_000;

function toRow(area: string, check: string, ok: boolean | null, detail = "", fix?: string): Row {
  const status: Status = ok === null ? "WARN" : ok ? "OK" : "FAIL";
  return { area, check, status, detail, ...(status !== "OK" && fix ? { fix } : {}) };
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
const firstLine = (err: unknown) => (message(err).split("\n")[0] ?? "").slice(0, 120);

export function inhouseTokenRow(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): Row {
  const res = resolveInhouseToken(env, nowMs);
  if (res.source === "none") {
    return toRow(
      "inhouse",
      "inhouse token",
      null,
      "unconfigured (neither INHOUSE_ACCESS_TOKEN nor ~/.ops/inhouse.token)",
      "ops inhouse login",
    );
  }
  const sourceLabel = res.source === "env" ? "INHOUSE_ACCESS_TOKEN" : "~/.ops/inhouse.token";
  if (res.malformed) {
    return toRow(
      "inhouse",
      "inhouse token",
      false,
      `malformed token in ${sourceLabel}${res.reason ? `: ${res.reason}` : ""}`,
      "ops inhouse login",
    );
  }
  if (res.expired) {
    const at = res.expiresAt ? ` at ${res.expiresAt}` : "";
    const ago =
      res.expiresInSeconds !== null ? ` (${formatDuration(res.expiresInSeconds)} ago)` : "";
    return toRow(
      "inhouse",
      "inhouse token",
      false,
      `expired${at}${ago} (${sourceLabel})`,
      "ops inhouse login",
    );
  }
  const ttl =
    res.expiresInSeconds !== null
      ? `, expires in ${formatDuration(res.expiresInSeconds)}`
      : ", no exp claim";
  const stale = res.staleEnvIgnored ? "; stale INHOUSE_ACCESS_TOKEN ignored" : "";
  return toRow("inhouse", "inhouse token", true, `valid (${sourceLabel}${ttl}${stale})`);
}

export function googleYouTubeRow(env: NodeJS.ProcessEnv = process.env, nowMs = Date.now()): Row {
  try {
    const st = getYouTubeAuthStatus(env, () => nowMs);
    if (!st.connected) {
      return toRow(
        "google",
        "youtube oauth",
        null,
        "not connected (optional; Gmail/Calendar/Drive unaffected)",
        "ops google youtube-login",
      );
    }
    if (st.expired && !st.hasRefreshToken) {
      return toRow(
        "google",
        "youtube oauth",
        false,
        "expired with no refresh token",
        "ops google youtube-login",
      );
    }
    const shortScopes = st.scopes.map((s) => s.split("/").pop() ?? s).join(", ");
    const state = st.expired
      ? "access token expired; refresh token stored"
      : st.expiresAt
        ? `expires ${st.expiresAt}`
        : "connected";
    return toRow("google", "youtube oauth", true, `${shortScopes || "youtube"} (${state})`);
  } catch (err) {
    return toRow("google", "youtube oauth", false, firstLine(err), "ops google youtube-login");
  }
}

/** Pick a human-readable identity out of a whoami-style response. */
function identity(out: unknown): string {
  if (typeof out === "string") return out;
  if (out && typeof out === "object") {
    const o = out as Record<string, unknown>;
    return String(o.login ?? o.email ?? o.Arn ?? o.name ?? "authenticated");
  }
  return "authenticated";
}

export function signInFix(provider: Provider, tier: ServerTier, cfg: Config | undefined): string {
  const configured = cfg ? tierCredentials(provider.id, tier, cfg) : undefined;
  if (configured && (configured.args.length || Object.keys(configured.env).length)) {
    return `sign in the identity set in providers.${provider.id}.credentials.${tier} (ops-onboarding skill)`;
  }
  const signIn = provider.onboarding?.signIn;
  const skill = provider.onboarding?.skill ? `; see the ${provider.onboarding.skill} skill` : "";
  if (!signIn) return `sign in to ${provider.displayName}${skill}`;
  return `in your terminal: ${signIn.command}${signIn.note ? ` — ${signIn.note}` : ""}${skill}`;
}

/** Format the `read hub` diagnostic row, including idle-shutdown recovery hints and route checks. */
export function readHubRow(opts: {
  health: ServeHealth | undefined;
  listener: HubListener;
  restarted?: boolean | undefined;
  expectedServers?: readonly string[] | undefined;
  origin?: string | undefined;
}): Row {
  const origin = opts.origin ?? SERVE_ORIGIN;
  const check = `read hub ${origin}`;
  if (opts.health) {
    const mounted = new Set(opts.health.servers);
    const missing = (opts.expectedServers ?? []).filter((id) => !mounted.has(id));
    if (missing.length > 0) {
      return toRow(
        "install",
        check,
        null,
        `pid ${opts.health.pid} missing route(s): ${missing.join(", ")}`,
        "ops serve --restart (then reconnect read MCP servers in your harness)",
      );
    }
    const base = `pid ${opts.health.pid} (${opts.health.servers.length} servers)`;
    return toRow(
      "install",
      check,
      true,
      opts.restarted
        ? `restarted ${base} — reconnect read MCP servers in resumed sessions if calls still fail`
        : base,
    );
  }
  if (opts.listener.listening) {
    return toRow(
      "install",
      check,
      false,
      `unexpected listener on ${origin}${opts.listener.pid ? ` (pid ${opts.listener.pid})` : ""}`,
      "ops serve --restart (then reconnect read MCP servers in your harness)",
    );
  }
  return toRow(
    "install",
    check,
    null,
    "down (connection refused — hub may have stopped after idle timeout on a resumed session)",
    "ops serve --background (or `litemcp serve --config <suite> --token-file ~/.ops/serve.token`), then reconnect read MCP servers in your harness",
  );
}

export interface GitRepoDirs {
  topDir: string;
  gitDir: string;
  commonDir: string;
  isLinkedWorktree: boolean;
}

/**
 * Resolves a repository's working tree root, `gitDir`, and shared `commonDir` (walking up from
 * `startDir`), supporting both primary `.git/` directories and linked-worktree `.git` gitfiles.
 */
export function resolveGitRepoDirs(startDir: string): GitRepoDirs | null {
  let cursor = resolve(startDir);
  while (true) {
    const dotGit = join(cursor, ".git");
    if (existsSync(dotGit)) {
      try {
        const st = lstatSync(dotGit);
        if (st.isDirectory()) {
          return {
            topDir: cursor,
            gitDir: dotGit,
            commonDir: dotGit,
            isLinkedWorktree: false,
          };
        }
        if (st.isFile()) {
          const text = readFileSync(dotGit, "utf8").trim();
          const match = /^gitdir:\s*(.+)$/im.exec(text);
          const rawGitDir = match?.[1]?.trim();
          if (!rawGitDir) return null;
          const gitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(cursor, rawGitDir);
          const commonFile = join(gitDir, "commondir");
          let commonDir = gitDir;
          if (existsSync(commonFile)) {
            const relCommon = readFileSync(commonFile, "utf8").trim();
            if (relCommon) {
              commonDir = isAbsolute(relCommon) ? resolve(relCommon) : resolve(gitDir, relCommon);
            }
          }
          return {
            topDir: cursor,
            gitDir,
            commonDir,
            isLinkedWorktree: true,
          };
        }
      } catch {
        return null;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function lookupEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (Object.hasOwn(env, name)) return env[name];
  if (platform !== "win32") return undefined;
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

export function prekHookRow(repoRoot = REPO_ROOT): Row | null {
  const dirs = resolveGitRepoDirs(repoRoot);
  const hookPath = join(dirs?.commonDir ?? join(repoRoot, ".git"), "hooks", "pre-commit");
  if (!existsSync(hookPath)) return null;
  let text: string;
  try {
    text = readFileSync(hookPath, "utf8");
  } catch {
    return null;
  }
  const match = /^PREK="([^"\r\n]+)"/m.exec(text);
  const prekPath = match?.[1]?.trim();
  if (!prekPath || prekPath === "prek") return null;
  if (existsSync(prekPath)) {
    return toRow("git", "pre-commit prek hook", true, prekPath);
  }
  return toRow(
    "git",
    "pre-commit prek hook",
    null,
    `references missing ${prekPath}`,
    "pnpm exec prek install",
  );
}

const VALID_GIT_CONFIG_KEY_RE = /^[A-Za-z0-9-]+(?:\..+)*\.[A-Za-z][A-Za-z0-9-]*$/;
const INDEXED_GIT_CONFIG_VAR_RE = /^GIT_CONFIG_(?:KEY|VALUE)_(\d+)$/i;
const EMPTY_GIT_CONFIG_PARAM_RE = /'[^'=]+='(?:\s|$)/;

/**
 * Detect broken `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_<i>`, `GIT_CONFIG_VALUE_<i>`, or
 * `GIT_CONFIG_PARAMETERS` environment state (e.g. Windows Python/PowerShell hooks dropping empty
 * `GIT_CONFIG_VALUE_<i>` entries so nested `git check-attr` fails with exit 128).
 * Reports only environment variable names, never values.
 */
export function gitConfigEnvRow(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Row | null {
  const rawCount = lookupEnvVar(env, "GIT_CONFIG_COUNT", platform)?.trim();
  const rawParams = lookupEnvVar(env, "GIT_CONFIG_PARAMETERS", platform)?.trim();
  const hasWinEmptyParams =
    platform === "win32" && Boolean(rawParams && EMPTY_GIT_CONFIG_PARAM_RE.test(rawParams));
  const orphanIndexed = Object.keys(env)
    .filter((k) => INDEXED_GIT_CONFIG_VAR_RE.test(k))
    .map((k) => k.toUpperCase())
    .sort();
  const clearFix =
    "clear GIT_CONFIG_COUNT and GIT_CONFIG_PARAMETERS (PowerShell: `Remove-Item Env:GIT_CONFIG_COUNT, Env:GIT_CONFIG_KEY_*, Env:GIT_CONFIG_VALUE_*, Env:GIT_CONFIG_PARAMETERS -ErrorAction SilentlyContinue`; POSIX: `unset GIT_CONFIG_COUNT GIT_CONFIG_PARAMETERS`) or define every GIT_CONFIG_KEY_<i>/GIT_CONFIG_VALUE_<i> pair";

  if (!rawCount || rawCount === "0") {
    const parts: string[] = [];
    if (hasWinEmptyParams) {
      parts.push(
        "GIT_CONFIG_PARAMETERS contains empty-value entries that disappear when Windows hooks spawn git",
      );
    }
    if (orphanIndexed.length > 0) {
      parts.push(
        `orphaned indexed variable(s) ${orphanIndexed.join(", ")} without GIT_CONFIG_COUNT`,
      );
    }
    if (parts.length === 0) return null;
    return toRow(
      "git",
      "GIT_CONFIG_COUNT environment",
      null,
      `${parts.join("; ")} (causes pre-commit/prek git hooks to fail with exit 128)`,
      clearFix,
    );
  }
  if (!/^\d+$/.test(rawCount)) {
    return toRow(
      "git",
      "GIT_CONFIG_COUNT environment",
      null,
      "invalid GIT_CONFIG_COUNT (causes git commands and hooks to fail with exit 128)",
      clearFix,
    );
  }
  const count = Math.min(Number(rawCount), 256);
  const missingValues: string[] = [];
  const emptyWinValues: string[] = [];
  const missingKeys: string[] = [];
  const invalidKeys: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const keyName = `GIT_CONFIG_KEY_${i}`;
    const valName = `GIT_CONFIG_VALUE_${i}`;
    const keyVal = lookupEnvVar(env, keyName, platform);
    const cfgVal = lookupEnvVar(env, valName, platform);
    if (keyVal === undefined) {
      missingKeys.push(keyName);
    } else if (!VALID_GIT_CONFIG_KEY_RE.test(keyVal.trim())) {
      invalidKeys.push(keyName);
    }
    if (cfgVal === undefined) {
      missingValues.push(valName);
    } else if (cfgVal === "" && platform === "win32") {
      emptyWinValues.push(valName);
    }
  }
  if (
    missingValues.length === 0 &&
    emptyWinValues.length === 0 &&
    missingKeys.length === 0 &&
    invalidKeys.length === 0 &&
    !hasWinEmptyParams
  ) {
    return null;
  }
  const parts: string[] = [];
  if (missingValues.length > 0) {
    parts.push(`missing ${missingValues.join(", ")}`);
  }
  if (emptyWinValues.length > 0) {
    parts.push(
      `empty ${emptyWinValues.join(", ")} disappears when Windows Python/PowerShell hooks spawn git`,
    );
  }
  if (missingKeys.length > 0) {
    parts.push(`missing ${missingKeys.join(", ")}`);
  }
  if (invalidKeys.length > 0) {
    parts.push(`invalid config key in ${invalidKeys.join(", ")}`);
  }
  if (hasWinEmptyParams) {
    parts.push(
      "GIT_CONFIG_PARAMETERS contains empty-value entries that disappear when Windows hooks spawn git",
    );
  }
  return toRow(
    "git",
    "GIT_CONFIG_COUNT environment",
    null,
    `GIT_CONFIG_COUNT=${count} has ${parts.join("; ")} (causes pre-commit/prek git hooks to fail with exit 128)`,
    clearFix,
  );
}

export interface CheckAttrProbeResult {
  ok: boolean;
  status: number | null;
  stderr: string;
}

function simulateHookSubprocessEnv(
  env: NodeJS.ProcessEnv,
  gitDir: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, GIT_DIR: gitDir };
  if (platform === "win32") {
    // Win32 SetEnvironmentVariable(name, "") and Python/MSYS2 pre-commit wrappers drop empty GIT_CONFIG_* entries.
    for (const [k, v] of Object.entries(next)) {
      if (v === "" && /^GIT_CONFIG_(?:KEY|VALUE)_\d+$/i.test(k)) {
        delete next[k];
      }
    }
  }
  return next;
}

function defaultProbeCheckAttr(
  gitDir: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): CheckAttrProbeResult {
  const res = spawnSync("git", ["check-attr", "filter", "-z", "--stdin"], {
    cwd,
    input: "README.md\0",
    env: simulateHookSubprocessEnv(env, gitDir, platform),
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    status: res.status,
    stderr: (res.stderr ?? "").trim(),
  };
}

/**
 * Detect Windows linked-worktree or pre-commit (`check-added-large-files` / `git check-attr`)
 * exit-128 failures triggered when a host harness (such as Codex) exports `GIT_CONFIG_COUNT`
 * pairs into the commit process (including empty `GIT_CONFIG_VALUE_<i>` entries lost on Windows).
 */
export function gitWorktreeHookRow(
  opts: {
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    platform?: NodeJS.Platform | undefined;
    probeCheckAttr?:
      | ((
          gitDir: string,
          cwd: string,
          env: NodeJS.ProcessEnv,
          platform?: NodeJS.Platform,
        ) => CheckAttrProbeResult)
      | undefined;
  } = {},
): Row | null {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const dirs = resolveGitRepoDirs(cwd);
  if (!dirs) return null;

  const hasPreCommit =
    existsSync(join(dirs.commonDir, "hooks", "pre-commit")) ||
    existsSync(join(dirs.topDir, ".pre-commit-config.yaml"));
  const rawCount = lookupEnvVar(env, "GIT_CONFIG_COUNT", platform)?.trim();
  const count = rawCount && /^\d+$/.test(rawCount) ? Number(rawCount) : 0;
  const hasConfigParams = Boolean(lookupEnvVar(env, "GIT_CONFIG_PARAMETERS", platform)?.trim());
  if (!dirs.isLinkedWorktree && !hasPreCommit) return null;
  if (count <= 0 && !hasConfigParams) return null;

  const scopedCommitFix =
    'run git commit in a subshell without GIT_CONFIG_COUNT overrides (PowerShell: `pwsh -NoProfile -Command "Remove-Item Env:GIT_CONFIG_COUNT, Env:GIT_CONFIG_KEY_*, Env:GIT_CONFIG_VALUE_*, Env:GIT_CONFIG_PARAMETERS -ErrorAction SilentlyContinue; git commit ..."`; POSIX: `env -u GIT_CONFIG_COUNT -u GIT_CONFIG_PARAMETERS git commit ...`) — never use `--no-verify`';

  const probeEnv = simulateHookSubprocessEnv(env, dirs.gitDir, platform);
  const probe = (opts.probeCheckAttr ?? defaultProbeCheckAttr)(
    dirs.gitDir,
    dirs.topDir,
    probeEnv,
    platform,
  );
  const checkName = dirs.isLinkedWorktree
    ? "worktree pre-commit git check-attr"
    : "pre-commit git check-attr";
  if (!probe.ok) {
    const code = probe.status !== null ? `exit ${probe.status}` : "non-zero exit";
    const errSnippet = probe.stderr ? `: ${probe.stderr.split(/\r?\n/)[0]?.slice(0, 120)}` : "";
    return toRow(
      "git",
      checkName,
      null,
      `git check-attr failed under hook GIT_DIR (${code}${errSnippet}) with GIT_CONFIG_COUNT=${rawCount ?? "unset"}`,
      scopedCommitFix,
    );
  }

  if (
    platform === "win32" &&
    dirs.isLinkedWorktree &&
    hasPreCommit &&
    (count > 0 || hasConfigParams)
  ) {
    const keyNames: string[] = [];
    for (let i = 0; i < Math.min(count, 8); i += 1) {
      const k = lookupEnvVar(env, `GIT_CONFIG_KEY_${i}`, platform)?.trim();
      if (k) keyNames.push(k);
    }
    const keysNote = keyNames.length > 0 ? ` (${keyNames.join(", ")})` : "";
    return toRow(
      "git",
      "worktree pre-commit git check-attr",
      null,
      `Windows linked worktree has pre-commit hooks and exported GIT_CONFIG_COUNT=${count}${keysNote}; MSYS2/Python hooks (e.g. check-added-large-files) can fail git check-attr with exit 128 during commit`,
      scopedCommitFix,
    );
  }

  return null;
}

/**
 * Informational diagnostic on Windows Codex sessions distinguishing Codex host command policy
 * (`execpolicy` / desktop sandbox) rejections from audited `ops-core [<rule-id>]` hook denials.
 */
export function codexWindowsHostPolicyRow(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Row | null {
  if (platform !== "win32") return null;
  const harness = lookupEnvVar(env, "LITEMCP_HARNESS", platform)?.trim().toLowerCase();
  const isCodex =
    harness === "codex" ||
    Boolean(lookupEnvVar(env, "CODEX_HOME", platform)?.trim()) ||
    Boolean(lookupEnvVar(env, "CODEX_SANDBOX", platform)?.trim());
  if (!isCodex) return null;
  return toRow(
    "sandbox",
    "Codex Windows host command policy",
    true,
    "host policy restricts GUI/hidden desktop app launches, disposable desktop profiles/HKCU registry edits, and compound Stop-Process + Remove-Item; ops-core blocks always show `ops-core [<rule-id>]` in ~/.ops/audit — prefer headless test runners (`cargo test`, `pnpm test`, `pytest`) with env/temp-file fixtures and `ops temp clean <dir>`",
  );
}

function privilegedRow(id: string, cfg: Config | undefined): Row {
  const privileged = privilegedEnabled(id, cfg);
  return toRow(
    id,
    "privileged tools",
    privileged ? null : true,
    privileged ? "ENABLED" : "disabled (default)",
    process.env.OPS_ALLOW_PRIVILEGED === "1"
      ? "unset OPS_ALLOW_PRIVILEGED when you are done"
      : `set providers.${id}.allowPrivileged to false when you are done`,
  );
}

async function checkProvider(
  plugin: string,
  cfg: Config | undefined,
  probeCfg: Config | undefined,
): Promise<Row[]> {
  const module = (await import(pathToFileURL(join(PLUGINS_DIR, plugin, "provider.ts")).href)) as {
    default: Provider;
  };
  const provider = module.default;
  const id = provider.id;
  const installFix = `ops setup ${plugin} --yes`;
  const out: Row[] = [];
  try {
    const bin = resolveBinary(provider.bin);
    out.push(toRow(id, `${provider.bin} on PATH`, true, bin.prefixArgs[0] ?? bin.command));
  } catch (err) {
    return [toRow(id, `${provider.bin} on PATH`, false, firstLine(err), installFix)];
  }
  for (const extra of (provider.requires ?? []).filter((b) => b !== provider.bin)) {
    try {
      resolveBinary(extra);
      out.push(toRow(id, `${extra} on PATH`, true));
    } catch (err) {
      out.push(toRow(id, `${extra} on PATH`, false, firstLine(err), installFix));
    }
  }

  let skipWhoami = false;
  if (id === "inhouse") {
    const tokenRow = inhouseTokenRow();
    out.push(tokenRow);
    skipWhoami = tokenRow.status !== "OK";
  } else {
    const { status: statusTool } = provider.onboarding ?? {};
    const status = provider.tools.find((t) => t.name === statusTool);
    if (status) {
      const fix = `${installFix} --optional`;
      try {
        const res = (await status.run({}, makeContext(provider, status, probeCfg))) as Record<
          string,
          unknown
        >;
        const ready = res.ready ?? Object.values(res.engines ?? {}).some(Boolean);
        const detail = String(res.distribution ?? res.mmdc ?? res.note ?? "").slice(0, 120);
        out.push(toRow(id, "toolchain", ready === true || null, detail, fix));
      } catch (err) {
        out.push(toRow(id, "toolchain", false, firstLine(err), fix));
      }
    }
  }

  const probe = provider.tools.find((t) => t.name === provider.onboarding?.whoami);
  if (!probe || skipWhoami) {
    if (probe) out.push(privilegedRow(id, cfg));
    return out;
  }

  // Tiers with the same credentials share one probe, so a CLI never refreshes one login twice at once.
  const probes = new Map<string, Promise<string>>();
  const tiers = await Promise.all(
    TIERS.map(async (tier) => {
      const key = cfg ? JSON.stringify(tierCredentials(id, tier, cfg)) : tier;
      const identityOf =
        probes.get(key) ??
        (async () => {
          const res = await probe.run({}, makeContext(provider, { ...probe, tier }, probeCfg));
          return identity(res).slice(0, 80);
        })();
      probes.set(key, identityOf);
      try {
        return toRow(id, `${tier} credentials`, true, await identityOf);
      } catch (err) {
        return toRow(
          id,
          `${tier} credentials`,
          false,
          firstLine(err),
          signInFix(provider, tier, cfg),
        );
      }
    }),
  );
  const extraRows = id === "google" ? [googleYouTubeRow()] : [];
  return [...out, ...tiers, ...extraRows, privilegedRow(id, cfg)];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(USAGE);
    process.exit(0);
  }

  let investigation: string | undefined;
  let bundleDir: string | undefined;
  let jsonFlag = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--json") {
      jsonFlag = true;
    } else if (arg === "--investigation") {
      const route = args[++i];
      if (investigation || !route || !["control", "github"].includes(route)) {
        console.error(USAGE);
        process.exit(64);
      }
      investigation = route;
    } else if (arg === "--dir") {
      const val = args[i + 1];
      if (!val) {
        console.error(`--dir requires a path\n\n${USAGE}`);
        process.exit(64);
      }
      bundleDir = val;
      i += 1;
    } else {
      console.error(`Unknown option ${arg}\n\n${USAGE}`);
      process.exit(64);
    }
  }

  if (investigation) {
    if (bundleDir) {
      console.error(USAGE);
      process.exit(64);
    }
    const report = await investigationProbe(investigation);
    console.log(
      jsonFlag
        ? JSON.stringify(report)
        : `${report.ok ? "OK" : "FAIL"} ${report.route}/${report.tool} · ${report.run} · ${report.elapsedMs}ms ${report.fix ?? ""}`,
    );
    process.exitCode = report.ok ? 0 : 1;
    return;
  }
  const rows: Row[] = [];
  const row = (...rowArgs: Parameters<typeof toRow>): void => {
    rows.push(toRow(...rowArgs));
  };

  const [major = 0] = process.versions.node.split(".").map(Number);
  row(
    "runtime",
    "node >= 24",
    major >= 24,
    process.versions.node,
    "winget install --id OpenJS.NodeJS.LTS --exact (Windows) or brew install node",
  );
  row(
    "runtime",
    "TypeScript type stripping",
    process.features.typescript !== false,
    String(process.features.typescript),
    "use a Node 24+ build without --no-experimental-strip-types",
  );
  const prekRow = prekHookRow();
  if (prekRow) rows.push(prekRow);
  const cwdDirs = resolveGitRepoDirs(process.cwd());
  if (cwdDirs && resolve(cwdDirs.topDir) !== resolve(REPO_ROOT)) {
    const cwdPrekRow = prekHookRow(cwdDirs.topDir);
    if (cwdPrekRow && cwdPrekRow.detail !== prekRow?.detail) {
      rows.push({ ...cwdPrekRow, check: "cwd pre-commit prek hook" });
    }
  }
  const gitEnvRow = gitConfigEnvRow();
  if (gitEnvRow) rows.push(gitEnvRow);
  const wtHookRow = gitWorktreeHookRow();
  if (wtHookRow) rows.push(wtHookRow);
  const hostPolicyRow = codexWindowsHostPolicyRow();
  if (hostPolicyRow) rows.push(hostPolicyRow);

  let litemcpBin: ReturnType<typeof resolveBinary> | undefined;
  try {
    litemcpBin = resolveBinary("litemcp");
    row("install", "litemcp on PATH", true, litemcpBin.prefixArgs[0] ?? litemcpBin.command);
  } catch (err) {
    row(
      "install",
      "litemcp on PATH",
      false,
      firstLine(err),
      "install `litemcp` globally so `litemcp serve`, `litemcp compile`, and `litemcp doctor` are on PATH",
    );
  }

  const fileToken = existsSync(serveTokenPath())
    ? readFileSync(serveTokenPath(), "utf8").trim()
    : undefined;
  const tokenMatches = fileToken !== undefined && process.env[SERVE_TOKEN_ENV] === fileToken;
  row(
    "install",
    `${SERVE_TOKEN_ENV} in this environment`,
    !fileToken ? false : tokenMatches || null,
    !fileToken ? "no token file" : tokenMatches ? "matches the token file" : "missing or different",
    !fileToken
      ? "ops install"
      : "restart your terminal or IDE so it inherits the variable (or use `--token-file ~/.ops/serve.token`)",
  );

  const wasUp = Boolean(await serveHealth(200));
  await ensureServer();
  const health = await serveHealth();
  const listener = health ? { listening: true } : await hubListenerPid(300);
  const readHubRowIndex = rows.length;
  rows.push(
    readHubRow({
      health,
      listener,
      restarted: !wasUp && Boolean(health),
    }),
  );

  if (litemcpBin && bundleDir) {
    const doctorArgs = [
      ...litemcpBin.prefixArgs,
      "doctor",
      "--dir",
      bundleDir,
      "--probe-url",
      `${SERVE_ORIGIN}/health`,
      "--json",
    ];
    const res = spawnSync(litemcpBin.command, doctorArgs, {
      encoding: "utf8",
      windowsHide: true,
    });
    try {
      const report = JSON.parse(res.stdout) as {
        checks?: {
          id: string;
          status: "pass" | "warn" | "fail";
          message: string;
          remediation?: string;
        }[];
      };
      for (const check of report.checks ?? []) {
        const ok = check.status === "pass" ? true : check.status === "warn" ? null : false;
        row("litemcp", check.id, ok, check.message, check.remediation);
      }
    } catch (err) {
      row(
        "litemcp",
        `litemcp doctor --dir ${bundleDir}`,
        false,
        firstLine(err),
        `run \`litemcp doctor --dir ${bundleDir}\` directly`,
      );
    }
  }

  let cfg: Config | undefined;
  try {
    cfg = loadConfig();
    const found = existsSync(configPath());
    row(
      "config",
      configPath(),
      found || null,
      found ? "loaded" : "missing, using defaults",
      "ops install",
    );
  } catch (err) {
    row("config", configPath(), false, message(err), `fix the JSON in ${configPath()}`);
  }

  const discoveredPlugins = suitePlugins(PLUGINS_DIR, cfg?.suite.disabledPlugins ?? []);
  const expectedReadServers = discoveredPlugins
    .filter((p) => p.enabled && p.provider)
    .map((p) => p.name.replace(/^ops-/, ""));
  rows[readHubRowIndex] = readHubRow({
    health,
    listener,
    restarted: !wasUp && Boolean(health),
    expectedServers: expectedReadServers,
  });
  for (const p of discoveredPlugins) {
    row(
      "plugins",
      p.name,
      p.enabled || null,
      p.enabled ? p.version : "disabled in config",
      "enable it with control_plugin_set if you want it",
    );
  }

  const probeCfg: Config | undefined = cfg && {
    ...cfg,
    execution: { ...cfg.execution, timeoutMs: PROBE_TIMEOUT_MS },
  };

  rows.push(
    ...(await Promise.all(providerPlugins().map((p) => checkProvider(p, cfg, probeCfg)))).flat(),
  );

  const ok = !rows.some((r) => r.status === "FAIL");
  if (jsonFlag) {
    console.log(JSON.stringify({ ok, rows }, null, 2));
  } else {
    console.table(rows.map(({ fix: _fix, ...r }) => r));
    const fixes = [...new Set(rows.flatMap((r) => (r.fix ? [`${r.status}  ${r.fix}`] : [])))];
    if (fixes.length) console.log(`\nTo fix:\n${fixes.map((f) => `  ${f}`).join("\n")}`);
  }
  process.exitCode = ok ? 0 : 1;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  await main();
}
