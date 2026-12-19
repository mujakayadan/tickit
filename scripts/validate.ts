#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { listPlugins, PLUGINS_DIR, REPO_ROOT } from "./lib.ts";

interface SuitePluginEntry {
  name?: string;
  source: string;
}
interface SuiteManifest {
  name?: string;
  version?: string;
  owner?: { name?: string };
  plugins?: SuitePluginEntry[];
  hub?: { entry?: string };
}
interface PluginManifest {
  name: string;
  version?: string;
  license?: string;
}

const REPO_LICENSE = "MIT";
const VALID_RULE_TRIGGERS = new Set(["always_on", "glob", "model_decision", "manual"]);

interface HookDef {
  command: string;
  matcher?: string;
  commandMatcher?: string;
  toolMatcher?: string;
}
interface HooksFile {
  version?: number;
  hooks?: Record<string, HookDef[]>;
}
interface McpFile {
  mcpServers: Record<string, { command?: string; args?: string[]; url?: string }>;
}
interface Frontmatter {
  fields: Record<string, string>;
  body: string;
}

const errors: string[] = [];
const fail = (where: string, msg: string) => errors.push(`${where}: ${msg}`);
const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

function frontmatter(path: string): Frontmatter | null {
  const text = readFileSync(path, "utf8");
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const fields: Record<string, string> = {};
  let lastKey: string | undefined;
  for (const line of (m[1] ?? "").split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (kv) {
      lastKey = kv[1] ?? "";
      fields[lastKey] = (kv[2] ?? "").replace(/^>-?\s*$/, "").trim();
    } else if (lastKey && /^\s+/.test(line)) {
      fields[lastKey] = `${fields[lastKey]} ${line.trim()}`.trim();
    }
  }
  return { fields, body: text.slice(m[0].length) };
}

const licensePath = join(REPO_ROOT, "LICENSE");
if (!existsSync(licensePath) || !readFileSync(licensePath, "utf8").startsWith("MIT License")) {
  fail("LICENSE", `repository LICENSE file must contain the ${REPO_LICENSE} license`);
}
const pkg = json<{ name?: string; version: string; license?: string }>(
  join(REPO_ROOT, "package.json"),
);
if (pkg.name !== "tickit") {
  fail("package.json", 'name must be "tickit"');
}
if (pkg.license !== REPO_LICENSE) {
  fail("package.json", `license must be "${REPO_LICENSE}"`);
}

if (existsSync(join(REPO_ROOT, ".cursor-plugin"))) {
  fail(".cursor-plugin", "legacy .cursor-plugin/ directory must be removed");
}

const suitePath = join(REPO_ROOT, ".litemcp", "suite.json");
const suiteVersion = pkg.version;
const listed = new Map<string, string>();
if (!existsSync(suitePath)) {
  fail(".litemcp/suite.json", "canonical suite manifest is required");
} else {
  const suite = json<SuiteManifest>(suitePath);
  if (suite.name !== "tickit") {
    fail(".litemcp/suite.json", 'name must be "tickit"');
  }
  if (suite.version !== suiteVersion) {
    fail(".litemcp/suite.json", `version must equal package.json version ${suiteVersion}`);
  }
  if (!suite.owner?.name?.trim()) {
    fail(".litemcp/suite.json", "owner.name is required");
  }
  const hubEntry = suite.hub?.entry;
  if (!hubEntry || hubEntry.startsWith("/") || hubEntry.includes("..")) {
    fail(".litemcp/suite.json", "hub.entry must be a relative path inside the suite root");
  }
  for (const entry of suite.plugins ?? []) {
    const name = entry.name ?? entry.source.replace(/^\.\/plugins\//, "");
    listed.set(name, entry.source);
  }
}

for (const dir of readdirSync(PLUGINS_DIR, { withFileTypes: true })) {
  if (!dir.isDirectory()) continue;
  if (existsSync(join(PLUGINS_DIR, dir.name, ".cursor-plugin"))) {
    fail(`plugins/${dir.name}`, "legacy .cursor-plugin/ directory must be removed");
  }
}

for (const plugin of listPlugins()) {
  const root = join(PLUGINS_DIR, plugin);
  const manifest = json<PluginManifest>(join(root, ".litemcp", "plugin.json"));
  if (manifest.name !== plugin) {
    fail(plugin, `plugin.json name "${manifest.name}" must match folder`);
  }
  if (manifest.version !== suiteVersion) {
    fail(plugin, `plugin.json version must equal the suite version ${suiteVersion}`);
  }
  if (manifest.license !== REPO_LICENSE) {
    fail(plugin, `plugin.json license must be "${REPO_LICENSE}" like the repository`);
  }
  const listedSource = listed.get(plugin);
  if (!listedSource) {
    fail(plugin, "missing from .litemcp/suite.json");
  } else if (listedSource !== `./plugins/${plugin}`) {
    fail(plugin, `suite.json source "${listedSource}" must be "./plugins/${plugin}"`);
  }

  const skillsDir = join(root, "skills");
  for (const skill of existsSync(skillsDir) ? readdirSync(skillsDir) : []) {
    const path = join(skillsDir, skill, "SKILL.md");
    const fm = existsSync(path) ? frontmatter(path) : null;
    const where = `${plugin}/skills/${skill}`;
    if (!fm) {
      fail(where, "SKILL.md with frontmatter required");
      continue;
    }
    if (fm.fields.name !== skill) fail(where, "frontmatter name must match folder");
    const description = fm.fields.description;
    if (!description || description.length > 1024) {
      fail(where, "description required (<=1024 chars)");
    }
    if (fm.body.split("\n").length > 500) fail(where, "SKILL.md must stay under 500 lines");
  }

  const rulesDir = join(root, "rules");
  for (const rule of existsSync(rulesDir) ? readdirSync(rulesDir) : []) {
    const fm = frontmatter(join(rulesDir, rule));
    if (!rule.endsWith(".md")) {
      fail(`${plugin}/rules/${rule}`, ".md rule with frontmatter required");
      continue;
    }
    if (!fm) {
      fail(`${plugin}/rules/${rule}`, "frontmatter required");
      continue;
    }
    if (!fm.fields.trigger || !VALID_RULE_TRIGGERS.has(fm.fields.trigger)) {
      fail(
        `${plugin}/rules/${rule}`,
        `canonical .md rule requires trigger (${[...VALID_RULE_TRIGGERS].join(" | ")})`,
      );
    }
    if (!fm.fields.description && fm.fields.trigger !== "always_on") {
      fail(`${plugin}/rules/${rule}`, "description frontmatter required");
    }
  }

  const agentsDir = join(root, "agents");
  for (const agent of existsSync(agentsDir) ? readdirSync(agentsDir) : []) {
    const fm = frontmatter(join(agentsDir, agent));
    if (!fm?.fields.name || !fm.fields.description) {
      fail(`${plugin}/agents/${agent}`, "name and description frontmatter required");
    }
  }

  const hooksPath = join(root, "hooks", "hooks.json");
  if (existsSync(hooksPath)) {
    const hooks = json<HooksFile>(hooksPath);
    if (hooks.version !== undefined && hooks.version !== 1) {
      fail(`${plugin}/hooks`, "hooks.json version must be 1");
    }
    for (const [event, defs] of Object.entries(hooks.hooks ?? {})) {
      if (!Array.isArray(defs)) continue;
      for (const def of defs) {
        const script = def.command.match(/hooks\/[\w.-]+\.ts/)?.[0];
        if (script && !existsSync(join(root, script))) {
          fail(`${plugin}/hooks`, `${event} references missing ${script}`);
        }
        for (const pattern of [def.matcher, def.commandMatcher, def.toolMatcher]) {
          if (!pattern) continue;
          try {
            new RegExp(pattern);
          } catch {
            fail(`${plugin}/hooks`, `${event} matcher is not a valid regex`);
          }
        }
      }
    }
  }

  const mcpPath = join(root, "mcp.json");
  if (existsSync(mcpPath)) {
    const rawMcp = readFileSync(mcpPath, "utf8");
    if (rawMcp.includes("${CURSOR_PLUGIN_ROOT}")) {
      fail(`${plugin}/mcp.json`, "must use ${PLUGIN_ROOT} instead of ${CURSOR_PLUGIN_ROOT}");
    }
    const isProvider = existsSync(join(root, "provider.ts"));
    for (const [name, def] of Object.entries(json<McpFile>(mcpPath).mcpServers)) {
      if (!isProvider) {
        // Bridge plugin: pin an external MCP (command + args), not ops-<id>-read/write.
        if (!("command" in def) || typeof def.command !== "string" || !def.command) {
          fail(`${plugin}/mcp.json`, `${name}: bridge servers need a command`);
        }
        if (!Array.isArray(def.args) || def.args.length === 0) {
          fail(`${plugin}/mcp.json`, `${name}: bridge servers need args`);
        }
        continue;
      }
      if (!/^ops-[a-z0-9]+-(read|write)$/.test(name)) {
        fail(`${plugin}/mcp.json`, `server "${name}" must be named ops-<provider>-<read|write>`);
      }
      if (name.endsWith("-read") !== "url" in def) {
        fail(`${plugin}/mcp.json`, `${name}: read servers use the shared url, write servers stdio`);
      }
      const entry = def.args?.find((a) => a.endsWith(".ts"));
      if (entry && !existsSync(entry.replace("${PLUGIN_ROOT}", root))) {
        fail(`${plugin}/mcp.json`, `${name} entry ${entry} missing`);
      }
    }
  }
}

// The repo runs the same GitOps workflows and community files that scaffolded projects get.
const SHARED_GITHUB: Record<string, string> = {
  "pr-policy.yml.jinja": ".github/workflows/pr-policy.yml",
  "release.yml.jinja": ".github/workflows/release.yml",
  "bug.yml.jinja": ".github/ISSUE_TEMPLATE/bug.yml",
  "feature.yml.jinja": ".github/ISSUE_TEMPLATE/feature.yml",
  "issue-config.yml.jinja": ".github/ISSUE_TEMPLATE/config.yml",
  "pull_request_template.md.jinja": ".github/pull_request_template.md",
};
const lf = (s: string) => s.replace(/\r\n/g, "\n");
for (const [fragment, copy] of Object.entries(SHARED_GITHUB)) {
  const source = readFileSync(join(REPO_ROOT, "templates", "_shared", "github", fragment), "utf8");
  const expected = lf(source.replace(/\{% (?:end)?raw %\}/g, ""));
  const path = join(REPO_ROOT, copy);
  if (!existsSync(path) || lf(readFileSync(path, "utf8")) !== expected) {
    fail(copy, `must match templates/_shared/github/${fragment} (without raw tags)`);
  }
}

const readmePath = join(REPO_ROOT, "README.md");
if (!existsSync(readmePath)) {
  fail("README.md", "missing repository README.md");
} else {
  const readme = readFileSync(readmePath, "utf8");
  const readmeLines = readme.trim().split(/\r?\n/).length;
  if (
    readmeLines < 20 ||
    !readme.includes("docs/plugins.md") ||
    !readme.includes("docs/setup.md")
  ) {
    fail(
      "README.md",
      "appears truncated or overwritten (expected >= 20 lines linking docs/plugins.md and docs/setup.md)",
    );
  }
}

for (const name of listed.keys()) {
  if (!listPlugins().includes(name)) {
    fail(".litemcp/suite.json", `lists unknown plugin ${name}`);
  }
}

if (errors.length) {
  console.error(errors.map((e) => `- ${e}`).join("\n"));
  process.exit(1);
}
console.log(`validated ${listPlugins().length} plugins`);
