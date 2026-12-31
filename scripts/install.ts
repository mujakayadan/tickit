#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveBinary } from "../packages/core/cli.ts";
import { loadConfig, opsHome } from "../packages/core/config.ts";
import {
  ALWAYS_ON,
  SERVE_TOKEN_ENV,
  type ServeHealth,
  serveHealth,
  serveTokenPath,
  suitePlugins,
} from "../packages/core/suite.ts";
import { compiledBundles } from "../plugins/ops-control/reports.ts";
import { PLUGINS_DIR, REPO_ROOT } from "./lib.ts";
import { ensureServer, type HubListener, hubListenerPid, stopServer } from "./serve-client.ts";

export type HarnessTarget =
  | "cursor"
  | "antigravity"
  | "claude-code"
  | "gemini-cli"
  | "codex"
  | "opencode"
  | "copilot";

export const HARNESS_TARGETS: readonly HarnessTarget[] = [
  "cursor",
  "antigravity",
  "claude-code",
  "gemini-cli",
  "codex",
  "opencode",
  "copilot",
];

export type InstallProfile = "starter" | "dev" | "full";
export const INSTALL_PROFILES: readonly InstallProfile[] = ["starter", "dev", "full"];

export const STARTER_PLUGINS: ReadonlySet<string> = new Set([
  "ops-core",
  "ops-control",
  "ops-github",
  "ops-fs",
  "ops-memory",
  "ops-scaffold",
  "ops-security",
  "ops-performance",
  "ops-standards",
  "ops-docs",
]);

export const NICHE_PLUGINS: readonly string[] = [
  "ops-inhouse",
  "ops-persona",
  "ops-rea",
  "ops-research",
  "ops-yarba",
  "ops-zenodo",
];

/** Compute `suite.disabledPlugins` for an install profile given all available suite plugins. */
export function disabledPluginsForProfile(
  profile: InstallProfile,
  allPlugins: readonly string[],
): string[] {
  switch (profile) {
    case "full":
      return [];
    case "dev": {
      const available = new Set(allPlugins);
      return NICHE_PLUGINS.filter((p) => available.has(p) && !ALWAYS_ON.includes(p)).sort();
    }
    case "starter":
      return allPlugins.filter((p) => !STARTER_PLUGINS.has(p) && !ALWAYS_ON.includes(p)).sort();
    default: {
      const exhaustive: never = profile;
      throw new Error(`Unsupported install profile: ${String(exhaustive)}`);
    }
  }
}

export function applyInstallProfile(
  configPath: string,
  profile: InstallProfile,
  pluginsRoot = join(REPO_ROOT, "plugins"),
): string[] {
  const allPlugins = readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("ops-"))
    .map((entry) => entry.name)
    .sort();
  const disabled = disabledPluginsForProfile(profile, allPlugins);
  let doc: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        doc = parsed as Record<string, unknown>;
      }
    } catch {
      /* recreate clean suite key */
    }
  }
  const suite =
    doc.suite && typeof doc.suite === "object" && !Array.isArray(doc.suite)
      ? ({ ...(doc.suite as Record<string, unknown>) } as Record<string, unknown>)
      : {};
  suite.disabledPlugins = disabled;
  doc.suite = suite;
  writeFileSync(configPath, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  return disabled;
}

export function defaultHarnessOutDir(target: HarnessTarget, home = homedir()): string {
  switch (target) {
    case "cursor":
      return join(home, ".cursor", "plugins", "local");
    case "antigravity":
      return join(home, ".gemini", "config", "plugins");
    case "claude-code":
      return join(home, ".claude", "plugins", "tickit");
    case "gemini-cli":
      return join(home, ".gemini", "extensions", "tickit");
    case "codex":
      return join(home, ".codex", "tickit");
    case "opencode":
      return join(home, ".config", "opencode", "tickit");
    case "copilot":
      return join(home, ".github", "tickit");
    default: {
      const exhaustive: never = target;
      throw new Error(`Unsupported harness target: ${String(exhaustive)}`);
    }
  }
}

export function compileArgsFor(
  target: HarnessTarget,
  sourceDir = REPO_ROOT,
  outDir = defaultHarnessOutDir(target),
  tokenFile = serveTokenPath(),
): string[] {
  const args = ["compile", sourceDir, "--to", target, "--out", outDir];
  switch (target) {
    case "cursor":
      args.push("--bridge-self", "--multiplex");
      break;
    case "antigravity":
      args.push(
        "--bridge-self",
        "--multiplex",
        "--stdio-env-proxy",
        "--token-file",
        tokenFile,
        "--autostart-hub",
      );
      break;
    case "claude-code":
      args.push("--multiplex");
      break;
    case "codex":
      args.push("--bridge-self");
      break;
    case "gemini-cli":
    case "opencode":
    case "copilot":
      break;
    default: {
      const exhaustive: never = target;
      throw new Error(`Unsupported harness target: ${String(exhaustive)}`);
    }
  }
  return args;
}

function codexMarketplacePluginPath(home: string, outDir: string, name: string): string {
  const full = join(outDir, name);
  const rel = relative(home, full);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return `./${rel.split(sep).join("/")}`;
  }
  return full.split(sep).join("/");
}

export function mergeTickitMarketplace(
  existing: unknown,
  pluginNames: string[],
  home = homedir(),
  outDir = defaultHarnessOutDir("codex", home),
) {
  const root =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  const plugins = Array.isArray(root.plugins)
    ? (root.plugins.filter((p) => p && typeof p === "object") as Record<string, unknown>[])
    : [];
  const paths = new Map(
    pluginNames.map((name) => [name, codexMarketplacePluginPath(home, outDir, name)]),
  );
  const merged = plugins.filter((plugin) => {
    const name = String(plugin.name ?? "");
    if (paths.has(name)) return false;
    const src =
      plugin.source && typeof plugin.source === "object" && !Array.isArray(plugin.source)
        ? (plugin.source as Record<string, unknown>)
        : undefined;
    const srcPath = typeof src?.path === "string" ? src.path : "";
    if (name.startsWith("ops-") && srcPath.includes(".codex/tickit/")) return false;
    return true;
  });
  for (const name of pluginNames) {
    merged.push({
      name,
      source: { source: "local", path: paths.get(name) },
      policy: { installation: "INSTALLED_BY_DEFAULT", authentication: "ON_INSTALL" },
      category: "Productivity",
    });
  }
  const existingName = typeof root.name === "string" ? root.name.trim() : "";
  const existingInterface =
    root.interface && typeof root.interface === "object" && !Array.isArray(root.interface)
      ? (root.interface as Record<string, unknown>)
      : {};
  const existingDisplay =
    typeof existingInterface.displayName === "string" ? existingInterface.displayName.trim() : "";
  return {
    ...root,
    name: existingName || "tickit",
    interface: {
      ...existingInterface,
      displayName: existingDisplay || "Tickit Ops Plugins",
    },
    plugins: merged,
  };
}

export function removeTickitMarketplace(existing: unknown, pluginNames: string[]) {
  const root =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? (existing as Record<string, unknown>)
      : {};
  const plugins = Array.isArray(root.plugins)
    ? (root.plugins.filter((p) => p && typeof p === "object") as Record<string, unknown>[])
    : [];
  const names = new Set(pluginNames);
  const remaining = plugins.filter((plugin) => {
    const pluginName = String(plugin.name ?? "");
    if (names.has(pluginName)) return false;
    const src =
      plugin.source && typeof plugin.source === "object" && !Array.isArray(plugin.source)
        ? (plugin.source as Record<string, unknown>)
        : undefined;
    const srcPath = typeof src?.path === "string" ? src.path : "";
    return !(pluginName.startsWith("ops-") && srcPath.includes(".codex/tickit/"));
  });
  return {
    ...root,
    plugins: remaining,
  };
}

const CODEX_AGENT_MARKER = "# managed-by: tickit";
const CODEX_RULES_START = "<!-- tickit:start -->";
const CODEX_RULES_END = "<!-- tickit:end -->";
const CODEX_MCP_START = "# tickit:mcp:start";
const CODEX_MCP_END = "# tickit:mcp:end";

interface CodexMcpJsonServer {
  url?: unknown;
  command?: unknown;
  args?: unknown;
  cwd?: unknown;
  env?: unknown;
  bearer_token_env_var?: unknown;
  http_headers?: unknown;
  env_http_headers?: unknown;
  enabled?: unknown;
}

function tomlStr(value: string): string {
  return JSON.stringify(value);
}

/** Render a Codex `[mcp_servers.<name>]` TOML block from compiled `.mcp.json` server entries. */
export function renderCodexMcpBlock(servers: Record<string, CodexMcpJsonServer>): string {
  const names = Object.keys(servers).sort((a, b) => a.localeCompare(b));
  const sections: string[] = [];
  for (const rawName of names) {
    const entry = servers[rawName];
    if (!entry) continue;
    const name = rawName.replaceAll("-", "_");
    const lines: string[] = [`[mcp_servers.${name}]`];
    if (typeof entry.url === "string") {
      lines.push(`url = ${tomlStr(entry.url)}`);
      if (typeof entry.bearer_token_env_var === "string" && entry.bearer_token_env_var) {
        lines.push(`bearer_token_env_var = ${tomlStr(entry.bearer_token_env_var)}`);
      }
    } else if (typeof entry.command === "string") {
      lines.push(`command = ${tomlStr(entry.command)}`);
      if (Array.isArray(entry.args) && entry.args.length > 0) {
        const strArgs = entry.args.filter((a): a is string => typeof a === "string");
        if (strArgs.length > 0) {
          lines.push(`args = [${strArgs.map(tomlStr).join(", ")}]`);
        }
      }
      if (typeof entry.cwd === "string" && entry.cwd) {
        lines.push(`cwd = ${tomlStr(entry.cwd)}`);
      }
    } else {
      continue;
    }
    if (entry.enabled === false) {
      lines.push("enabled = false");
    }
    if (entry.env && typeof entry.env === "object" && !Array.isArray(entry.env)) {
      const envEntries = Object.entries(entry.env).filter(
        (pair): pair is [string, string] => typeof pair[1] === "string",
      );
      if (envEntries.length > 0) {
        lines.push("", `[mcp_servers.${name}.env]`);
        for (const [k, v] of envEntries) lines.push(`${k} = ${tomlStr(v)}`);
      }
    }
    if (
      entry.http_headers &&
      typeof entry.http_headers === "object" &&
      !Array.isArray(entry.http_headers)
    ) {
      const headerEntries = Object.entries(entry.http_headers).filter(
        (pair): pair is [string, string] => typeof pair[1] === "string",
      );
      if (headerEntries.length > 0) {
        lines.push("", `[mcp_servers.${name}.http_headers]`);
        for (const [k, v] of headerEntries) lines.push(`${k} = ${tomlStr(v)}`);
      }
    }
    if (
      entry.env_http_headers &&
      typeof entry.env_http_headers === "object" &&
      !Array.isArray(entry.env_http_headers)
    ) {
      const envHeaderEntries = Object.entries(entry.env_http_headers).filter(
        (pair): pair is [string, string] => typeof pair[1] === "string",
      );
      if (envHeaderEntries.length > 0) {
        lines.push("", `[mcp_servers.${name}.env_http_headers]`);
        for (const [k, v] of envHeaderEntries) lines.push(`${k} = ${tomlStr(v)}`);
      }
    }
    sections.push(lines.join("\n"));
  }
  return sections.join("\n\n");
}

/** Merge Tickit's managed MCP server tables into `~/.codex/config.toml` without disturbing user tables. */
export function mergeCodexConfigToml(existing: string, mcpBlock: string): string {
  const header = "# Managed by `ops install --to codex`. Do not edit inside this block.";
  const block = `${CODEX_MCP_START}\n${header}\n\n${mcpBlock.trim()}\n${CODEX_MCP_END}`;
  const startIdx = existing.indexOf(CODEX_MCP_START);
  const endIdx = existing.indexOf(CODEX_MCP_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + CODEX_MCP_END.length).trimStart();
    return `${[before, block, after].filter(Boolean).join("\n\n")}\n`;
  }
  const trimmed = existing.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

/** Remove Tickit's managed MCP server block from `~/.codex/config.toml`. */
export function stripCodexConfigToml(existing: string): string {
  const startIdx = existing.indexOf(CODEX_MCP_START);
  const endIdx = existing.indexOf(CODEX_MCP_END);
  if (startIdx < 0 || endIdx <= startIdx) return existing;
  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + CODEX_MCP_END.length).trimStart();
  const joined = [before, after].filter(Boolean).join("\n\n");
  return joined ? `${joined}\n` : "";
}

/** Sync enabled Tickit `.mcp.json` servers into `~/.codex/config.toml` for Codex desktop discovery. */
export function syncCodexMcpConfig(
  outDir: string,
  home = homedir(),
  disabledPlugins: readonly string[] = loadConfig({ reload: true }).suite.disabledPlugins,
): number {
  const disabled = new Set(disabledPlugins);
  const servers: Record<string, CodexMcpJsonServer> = {};
  const pluginNames = readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of pluginNames) {
    if (!ALWAYS_ON.includes(name) && disabled.has(name)) continue;
    const mcpPath = join(outDir, name, ".mcp.json");
    if (!existsSync(mcpPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as {
        mcpServers?: Record<string, CodexMcpJsonServer>;
      };
      if (!parsed.mcpServers || typeof parsed.mcpServers !== "object") continue;
      for (const [serverName, entry] of Object.entries(parsed.mcpServers)) {
        if (!entry || typeof entry !== "object") continue;
        servers[serverName] = entry;
      }
    } catch {
      // Skip malformed bundle .mcp.json.
    }
  }
  const count = Object.keys(servers).length;
  if (count === 0) return 0;
  const codexDir = join(home, ".codex");
  const configPath = join(codexDir, "config.toml");
  mkdirSync(codexDir, { recursive: true });
  const existing = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
  const merged = mergeCodexConfigToml(existing, renderCodexMcpBlock(servers));
  writeFileSync(configPath, merged, "utf8");
  console.log(`synced ${count} Tickit MCP server(s) into ${configPath}`);
  return count;
}

/** Remove Tickit's managed MCP server block from `~/.codex/config.toml`. */
export function removeCodexMcpConfig(home = homedir()): boolean {
  const configPath = join(home, ".codex", "config.toml");
  if (!existsSync(configPath)) return false;
  const existing = readFileSync(configPath, "utf8");
  if (!existing.includes(CODEX_MCP_START)) return false;
  const stripped = stripCodexConfigToml(existing);
  writeFileSync(configPath, stripped, "utf8");
  console.log(`removed Tickit MCP servers block from ${configPath}`);
  return true;
}

export function mergeCodexAgentsMd(existing: string, rulesSection: string): string {
  const block = `${CODEX_RULES_START}\n${rulesSection.trim()}\n${CODEX_RULES_END}`;
  const startIdx = existing.indexOf(CODEX_RULES_START);
  const endIdx = existing.indexOf(CODEX_RULES_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx).trimEnd();
    const after = existing.slice(endIdx + CODEX_RULES_END.length).trimStart();
    return `${[before, block, after].filter(Boolean).join("\n\n")}\n`;
  }
  const trimmed = existing.trimEnd();
  return trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
}

export function stripCodexAgentsMd(existing: string): string {
  const startIdx = existing.indexOf(CODEX_RULES_START);
  const endIdx = existing.indexOf(CODEX_RULES_END);
  if (startIdx < 0 || endIdx <= startIdx) return existing;
  const before = existing.slice(0, startIdx).trimEnd();
  const after = existing.slice(endIdx + CODEX_RULES_END.length).trimStart();
  const joined = [before, after].filter(Boolean).join("\n\n");
  return joined ? `${joined}\n` : "";
}

export function syncCodexRules(
  outDir: string,
  home = homedir(),
  disabledPlugins: readonly string[] = loadConfig({ reload: true }).suite.disabledPlugins,
): number {
  const disabled = new Set(disabledPlugins);
  const seenBodies = new Set<string>();
  const sections: string[] = [];
  const pluginNames = readdirSync(outDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const name of pluginNames) {
    if (!ALWAYS_ON.includes(name) && disabled.has(name)) continue;
    const agentsMdPath = join(outDir, name, "AGENTS.md");
    if (!existsSync(agentsMdPath)) continue;
    const body = readFileSync(agentsMdPath, "utf8").trim();
    if (!body || seenBodies.has(body)) continue;
    seenBodies.add(body);
    sections.push(`<!-- plugin: ${name} -->\n${body}`);
  }
  if (sections.length === 0) return 0;
  const codexDir = join(home, ".codex");
  const targetPath = join(codexDir, "AGENTS.md");
  mkdirSync(codexDir, { recursive: true });
  const existing = existsSync(targetPath) ? readFileSync(targetPath, "utf8") : "";
  const header = "# Tickit global rules (managed by `ops install --to codex`)";
  const merged = mergeCodexAgentsMd(existing, `${header}\n\n${sections.join("\n\n---\n\n")}`);
  writeFileSync(targetPath, merged, "utf8");
  console.log(`synced ${sections.length} Tickit rule bundle(s) into ${targetPath}`);
  return sections.length;
}

function removeCodexRules(home = homedir()): boolean {
  const targetPath = join(home, ".codex", "AGENTS.md");
  if (!existsSync(targetPath)) return false;
  const existing = readFileSync(targetPath, "utf8");
  if (!existing.includes(CODEX_RULES_START)) return false;
  const stripped = stripCodexAgentsMd(existing);
  if (!stripped.trim()) {
    rmSync(targetPath, { force: true });
    console.log(`removed ${targetPath}`);
  } else {
    writeFileSync(targetPath, stripped, "utf8");
    console.log(`removed Tickit rules block from ${targetPath}`);
  }
  return true;
}

export function syncCodexAgents(
  outDir: string,
  home = homedir(),
  disabledPlugins: readonly string[] = loadConfig({ reload: true }).suite.disabledPlugins,
): number {
  const disabled = new Set(disabledPlugins);
  const agentsTargetDir = join(home, ".codex", "agents");
  const expected = new Set<string>();
  let synced = 0;

  for (const pluginEntry of readdirSync(outDir, { withFileTypes: true })) {
    if (!pluginEntry.isDirectory()) continue;
    if (!ALWAYS_ON.includes(pluginEntry.name) && disabled.has(pluginEntry.name)) continue;
    const pluginAgentsDir = join(outDir, pluginEntry.name, ".codex", "agents");
    if (!existsSync(pluginAgentsDir)) continue;
    mkdirSync(agentsTargetDir, { recursive: true });
    for (const file of readdirSync(pluginAgentsDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".toml")) continue;
      const body = readFileSync(join(pluginAgentsDir, file.name), "utf8");
      const content = body.startsWith(CODEX_AGENT_MARKER) ? body : `${CODEX_AGENT_MARKER}\n${body}`;
      writeFileSync(join(agentsTargetDir, file.name), content, "utf8");
      expected.add(file.name);
      synced += 1;
    }
  }

  if (existsSync(agentsTargetDir)) {
    for (const file of readdirSync(agentsTargetDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith(".toml") || expected.has(file.name)) continue;
      const full = join(agentsTargetDir, file.name);
      if (readFileSync(full, "utf8").startsWith(CODEX_AGENT_MARKER)) {
        rmSync(full, { force: true });
      }
    }
  }

  if (synced > 0) {
    console.log(`synced ${synced} Tickit subagent(s) into ${agentsTargetDir}`);
  }
  return synced;
}

function removeCodexAgents(home = homedir()): number {
  const agentsTargetDir = join(home, ".codex", "agents");
  if (!existsSync(agentsTargetDir)) return 0;
  let removed = 0;
  for (const file of readdirSync(agentsTargetDir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".toml")) continue;
    const full = join(agentsTargetDir, file.name);
    if (readFileSync(full, "utf8").startsWith(CODEX_AGENT_MARKER)) {
      rmSync(full, { force: true });
      removed += 1;
    }
  }
  if (removed > 0) {
    console.log(`removed ${removed} Tickit subagent(s) from ${agentsTargetDir}`);
  }
  return removed;
}

function unregisterCodexPlugins(): void {
  const home = homedir();
  removeCodexAgents(home);
  removeCodexRules(home);
  removeCodexMcpConfig(home);
  const marketplacePath = join(home, ".agents", "plugins", "marketplace.json");
  if (!existsSync(marketplacePath)) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(marketplacePath, "utf8"));
  } catch {
    return;
  }
  const root =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  const marketplaceName =
    typeof root.name === "string" && root.name.trim() ? root.name.trim() : "tickit";
  const plugins = Array.isArray(root.plugins)
    ? (root.plugins.filter((p) => p && typeof p === "object") as Record<string, unknown>[])
    : [];
  const tickitNames = plugins
    .filter((p) => {
      const name = String(p.name ?? "");
      const src =
        p.source && typeof p.source === "object" && !Array.isArray(p.source)
          ? (p.source as Record<string, unknown>)
          : undefined;
      const srcPath = typeof src?.path === "string" ? src.path : "";
      return name.startsWith("ops-") && srcPath.includes(".codex/tickit/");
    })
    .map((p) => String(p.name));

  if (tickitNames.length > 0) {
    try {
      const codex = resolveBinary("codex");
      for (const name of tickitNames) {
        spawnSync(
          codex.command,
          [...codex.prefixArgs, "plugin", "remove", `${name}@${marketplaceName}`, "--json"],
          { encoding: "utf8" },
        );
      }
    } catch {
      // codex CLI may not be installed during uninstall.
    }
  }

  const next = removeTickitMarketplace(parsed, tickitNames);
  if (next.plugins.length === 0) {
    rmSync(marketplacePath, { force: true });
    console.log(`removed ${marketplacePath}`);
  } else {
    writeFileSync(marketplacePath, `${JSON.stringify(next, null, 2)}\n`);
    console.log(`removed ${tickitNames.length} Tickit plugin(s) from ${marketplacePath}`);
  }
}

function removeDirResilient(dir: string): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES") {
      throw err;
    }
    // Running IDEs on Windows may lock a plugin folder handle; clear inner files best-effort.
    try {
      for (const child of readdirSync(dir)) {
        try {
          rmSync(join(dir, child), { recursive: true, force: true });
        } catch {
          /* best-effort cleanup */
        }
      }
    } catch {
      /* ignore */
    }
    console.warn(
      `warning: could not remove locked directory ${dir} (${code}); inner files cleared`,
    );
    return false;
  }
}

// Only explicitly retired Tickit IDs may be pruned when absent from the source suite.
// Output directories can be shared with independent plugins, including ones named ops-*.
const RETIRED_TICKIT_PLUGIN_IDS = new Set(["ops-models"]);

/**
 * Remove compiled plugins whose canonical manifest `targets` excludes `target`,
 * or whose ID is explicitly retired and no longer present in the suite.
 */
export function pruneNonTargetPlugins(
  target: HarnessTarget,
  targetOut: string,
  pluginsRoot = join(REPO_ROOT, "plugins"),
): string[] {
  const removed: string[] = [];
  if (!existsSync(pluginsRoot) || !existsSync(targetOut)) return removed;

  const present = new Set<string>();
  for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    present.add(entry.name);
    const manifestPath = join(pluginsRoot, entry.name, ".litemcp", "plugin.json");
    if (!existsSync(manifestPath)) continue;
    let targets: unknown;
    try {
      const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { targets?: unknown };
      targets = parsed.targets;
    } catch {
      continue;
    }
    if (!Array.isArray(targets) || targets.length === 0) continue;
    const allowed = targets.filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.includes(target)) {
      const compiledDir = join(targetOut, entry.name);
      if (existsSync(compiledDir) && removeDirResilient(compiledDir)) {
        removed.push(entry.name);
      }
    }
  }

  for (const entry of readdirSync(targetOut, { withFileTypes: true })) {
    if (!entry.isDirectory() || !RETIRED_TICKIT_PLUGIN_IDS.has(entry.name)) continue;
    if (present.has(entry.name)) continue;
    const staleDir = join(targetOut, entry.name);
    if (removeDirResilient(staleDir)) {
      removed.push(entry.name);
    }
  }
  return removed;
}

function registerCodexPlugins(outDir: string): void {
  const home = homedir();
  const marketplaceDir = join(home, ".agents", "plugins");
  const marketplacePath = join(marketplaceDir, "marketplace.json");
  const names = readdirSync(outDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isDirectory() && existsSync(join(outDir, entry.name, ".codex-plugin", "plugin.json")),
    )
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) throw new Error(`No native Codex plugins found in ${outDir}`);
  let existing: unknown = {};
  if (existsSync(marketplacePath)) existing = JSON.parse(readFileSync(marketplacePath, "utf8"));
  mkdirSync(marketplaceDir, { recursive: true });
  const merged = mergeTickitMarketplace(existing, names, home, resolve(outDir));
  writeFileSync(marketplacePath, `${JSON.stringify(merged, null, 2)}\n`);
  console.log(`registered ${names.length} Tickit plugins in ${marketplacePath}`);
  syncCodexAgents(outDir, home);
  syncCodexRules(outDir, home);
  let codex: ReturnType<typeof resolveBinary>;
  try {
    codex = resolveBinary("codex");
  } catch {
    syncCodexMcpConfig(outDir, home);
    console.log(
      `codex CLI not found on PATH; synced Tickit MCP servers directly into ${join(home, ".codex", "config.toml")} for Codex desktop`,
    );
    return;
  }
  for (const name of names) {
    const result = spawnSync(
      codex.command,
      [...codex.prefixArgs, "plugin", "add", `${name}@${merged.name}`, "--json"],
      { encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(
        `codex plugin add ${name}@${merged.name} failed: ${(result.stderr || result.stdout || result.error?.message || "unknown error").trim()}`,
      );
    }
  }
  removeCodexMcpConfig(home);
  console.log(`installed ${names.length} Tickit plugins in Codex`);
}

export interface ReconcileHubDeps {
  probeHealth?: (() => Promise<ServeHealth | undefined>) | undefined;
  probeListener?: (() => Promise<HubListener>) | undefined;
  stop?: (() => Promise<boolean>) | undefined;
  ensure?: (() => Promise<ServeHealth | undefined>) | undefined;
  installedTargets?: readonly string[] | undefined;
  expectedServers?: readonly string[] | undefined;
}

/**
 * Keep an already-healthy read hub running across `ops install` when all expected provider routes
 * are mounted (preventing transient `mcp_down` failures for concurrent HTTP-hub sessions while
 * `scripts/hub.ts` hot-reloads changed plugins), and always ensure the hub is up whenever it was
 * already listening or any direct HTTP-hub harness (`codex`, `cursor`, etc.) is installed.
 */
export async function reconcileReadHubAfterInstall(
  targets: readonly HarnessTarget[],
  deps: ReconcileHubDeps = {},
): Promise<{
  action: "kept" | "restarted" | "started" | "stopped" | "noop";
  health?: ServeHealth | undefined;
  message?: string | undefined;
}> {
  const probeHealth = deps.probeHealth ?? (() => serveHealth(300));
  const probeListener = deps.probeListener ?? (() => hubListenerPid(300));
  const stop = deps.stop ?? (() => stopServer());
  const ensure = deps.ensure ?? (() => ensureServer());
  const installed = deps.installedTargets ?? compiledBundles().map((b) => b.target);
  const expectedServers =
    deps.expectedServers ??
    suitePlugins(PLUGINS_DIR, loadConfig().suite.disabledPlugins)
      .filter((p) => p.enabled && p.provider)
      .map((p) => p.name.replace(/^ops-/, ""));

  const health = await probeHealth();
  if (health) {
    const mounted = new Set(health.servers);
    const hasAllExpected = expectedServers.every((s) => mounted.has(s));
    if (hasAllExpected) {
      return {
        action: "kept",
        health,
        message: `read hub healthy (pid ${health.pid}, ${health.servers.length} servers; plugin changes hot-reload automatically)`,
      };
    }
  }

  const listener = health ? { listening: true, pid: health.pid } : await probeListener();
  const hasHttpHubHarness = [...targets, ...installed].some((t) => t !== "antigravity");

  if (listener.listening) {
    const stopped = await stop();
    if (!stopped) {
      return { action: "noop" };
    }
    const restarted = await ensure();
    return {
      action: restarted ? "restarted" : "stopped",
      health: restarted,
      message: restarted
        ? `restarted the read hub (pid ${restarted.pid}, ${restarted.servers.length} servers)`
        : "stopped the running read hub; run `ops serve --background` to start an updated one",
    };
  }

  if (hasHttpHubHarness) {
    const started = await ensure();
    if (started) {
      return {
        action: "started",
        health: started,
        message: `started the read hub (pid ${started.pid}, ${started.servers.length} servers)`,
      };
    }
  }

  return { action: "noop" };
}

const USAGE = `Usage: ops install [--uninstall] [--no-user-env] [--profile <starter|dev|full>] [--to <harness>] [--out <dir>]

Sets up ~/.ops/ (bin launchers, serve.token, config.json) and optionally compiles
tickit bundles via \`litemcp compile\` for one or more target harnesses:
  ${HARNESS_TARGETS.join(", ")}

Profiles (--profile):
  starter   core 10 plugins only (guardrails, control, github, fs, memory, scaffold, 4 reviewers)
  dev       default lean suite (core + cloud/productivity/diagrams/mesh; disables niche plugins)
  full      all suite plugins enabled`;

interface ParsedInstallArgs {
  uninstall: boolean;
  manageUserEnv: boolean;
  profile: InstallProfile | undefined;
  targets: HarnessTarget[];
  outDir: string | undefined;
  help: boolean;
}

function parseArgs(argv: string[]): ParsedInstallArgs {
  let uninstall = false;
  let manageUserEnv = true;
  let profile: InstallProfile | undefined;
  const targets: HarnessTarget[] = [];
  let outDir: string | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--uninstall") {
      uninstall = true;
    } else if (arg === "--no-user-env") {
      manageUserEnv = false;
    } else if (arg === "--profile") {
      const raw = argv[i + 1];
      if (!raw || !INSTALL_PROFILES.includes(raw as InstallProfile)) {
        throw new Error(`--profile requires one of: ${INSTALL_PROFILES.join(", ")}`);
      }
      profile = raw as InstallProfile;
      i += 1;
    } else if (arg === "--to") {
      const raw = argv[i + 1];
      if (!raw) throw new Error("--to requires a harness target");
      i += 1;
      for (const item of raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
        if (!HARNESS_TARGETS.includes(item as HarnessTarget)) {
          throw new Error(`Unknown harness "${item}". Expected: ${HARNESS_TARGETS.join(", ")}`);
        }
        targets.push(item as HarnessTarget);
      }
    } else if (arg === "--out") {
      const raw = argv[i + 1];
      if (!raw) throw new Error("--out requires a directory");
      i += 1;
      outDir = raw;
    } else {
      throw new Error(`Unknown option "${arg}"`);
    }
  }

  if (outDir && targets.length !== 1) {
    throw new Error("--out requires exactly one --to <harness>");
  }

  return { uninstall, manageUserEnv, profile, targets: [...new Set(targets)], outDir, help };
}

async function main(): Promise<void> {
  let parsed: ParsedInstallArgs;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    process.exit(64);
  }
  if (parsed.help) {
    console.log(USAGE);
    return;
  }

  const { uninstall, manageUserEnv, profile, targets, outDir } = parsed;
  const home = opsHome();
  const binDir = join(home, "bin");
  const opsScript = join(REPO_ROOT, "scripts", "ops.ts");
  const launchers: Record<string, string> = {
    "ops.cmd": `@echo off\r\nnode "${opsScript}" %*\r\n`,
    ops: `#!/bin/sh\nexec node "${opsScript.replaceAll("\\", "/")}" "$@"\n`,
  };
  if (uninstall) {
    for (const name of Object.keys(launchers)) rmSync(join(binDir, name), { force: true });
  } else {
    mkdirSync(binDir, { recursive: true });
    for (const [name, content] of Object.entries(launchers)) {
      writeFileSync(join(binDir, name), content, { mode: 0o755 });
    }
  }
  console.log(`${uninstall ? "removed" : "wrote  "} the ops command in ${binDir}`);

  // The read hub's bearer token: a random local secret, never a provider credential.
  const tokenFile = serveTokenPath();
  if (uninstall) {
    await stopServer();
    rmSync(tokenFile, { force: true });
  } else if (!existsSync(tokenFile)) {
    mkdirSync(home, { recursive: true });
    writeFileSync(tokenFile, randomBytes(32).toString("base64url"), { mode: 0o600 });
    console.log(`created the read hub token in ${tokenFile}`);
  }
  const token = uninstall ? "" : readFileSync(tokenFile, "utf8").trim();

  if (manageUserEnv && process.platform === "win32") {
    // Edits the raw PATH value so %VAR% entries survive; SetEnvironmentVariable broadcasts the change.
    // The token travels in the child's environment, not on its command line.
    const script = `
$dir = '${binDir.replaceAll("'", "''")}'
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$parts = @($raw -split ';' | Where-Object { $_ -and $_ -ne $dir })
if (${uninstall ? "$false" : "$true"}) { $parts += $dir }
$next = $parts -join ';'
if ($next -ne $raw) {
  $key.SetValue('Path', $next, [Microsoft.Win32.RegistryValueKind]::ExpandString)
  'path'
}
$token = $env:OPS_NEW_TOKEN
if ([Environment]::GetEnvironmentVariable('${SERVE_TOKEN_ENV}', 'User') -ne $token) {
  [Environment]::SetEnvironmentVariable('${SERVE_TOKEN_ENV}', $(if ($token) { $token } else { $null }), 'User')
  'token'
} else {
  [Environment]::SetEnvironmentVariable('OPS_ENV_REFRESH', $null, 'User')
}`;
    const changed = execFileSync(
      "powershell",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", env: { ...process.env, OPS_NEW_TOKEN: token } },
    )
      .split(/\r?\n/)
      .map((l) => l.trim());
    if (changed.includes("path")) {
      console.log(
        `${uninstall ? "removed" : "added  "} ${binDir} ${uninstall ? "from" : "to"} your user PATH (new terminals see it)`,
      );
    }
    if (changed.includes("token")) {
      console.log(
        uninstall
          ? `removed ${SERVE_TOKEN_ENV} from your user environment`
          : `set     ${SERVE_TOKEN_ENV} in your user environment. Restart your terminal or IDE so it inherits it.`,
      );
    }
  } else if (manageUserEnv && !uninstall) {
    console.log("add to your shell profile, then restart your terminal or IDE:");
    if (!(process.env.PATH ?? "").split(":").includes(binDir)) {
      console.log(`  export PATH="${binDir}:$PATH"`);
    }
    console.log(`  export ${SERVE_TOKEN_ENV}="$(cat ${tokenFile})"`);
  }

  if (uninstall) {
    unregisterCodexPlugins();
    return;
  }

  mkdirSync(home, { recursive: true });
  const cfg = join(home, "config.json");
  if (!existsSync(cfg)) {
    copyFileSync(join(REPO_ROOT, "config.example.json"), cfg);
    console.log(
      `\ncreated ${cfg} from config.example.json — review credentials/scope before using write tools`,
    );
  }
  if (profile) {
    const disabled = applyInstallProfile(cfg, profile);
    console.log(
      `applied install profile "${profile}" (${disabled.length} disabled plugin(s) in ${cfg})`,
    );
  }

  if (targets.length > 0) {
    const bin = resolveBinary("litemcp");
    for (const target of targets) {
      const targetOut = outDir ?? defaultHarnessOutDir(target);
      const args = compileArgsFor(target, REPO_ROOT, targetOut, tokenFile);
      console.log(`\n> litemcp ${args.join(" ")}`);
      const res = spawnSync(bin.command, [...bin.prefixArgs, ...args], { stdio: "inherit" });
      if (res.status !== 0) {
        process.exitCode = res.status ?? 1;
        return;
      }
      const pruned = pruneNonTargetPlugins(target, targetOut);
      if (pruned.length > 0) {
        console.log(`skipped ${pruned.join(", ")} for ${target} (target-restricted)`);
      }
      if (target === "codex") registerCodexPlugins(targetOut);
    }
    const hubOutcome = await reconcileReadHubAfterInstall(targets);
    if (hubOutcome.message) {
      console.log(hubOutcome.message);
    }
  } else {
    console.log(
      `\nCompile for your harness with \`ops install --to <harness>\` (${HARNESS_TARGETS.join(", ")}) or run \`litemcp compile\` directly.`,
    );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) await main();
