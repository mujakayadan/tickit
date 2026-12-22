import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveBinary } from "../packages/core/cli.ts";
import { SERVE_ORIGIN, serveToken, serveTokenPath } from "../packages/core/suite.ts";
import { PLUGINS_DIR, REPO_ROOT } from "./lib.ts";
import {
  formatHubUnavailableError,
  isHubConnectionRefused,
  routerMetricsPath,
} from "./serve-client.ts";

export interface BenchCase {
  id: string;
  query: string;
  expectedPlugins: string[];
  tier: "read" | "write" | "privileged";
  composite?: boolean;
}

export interface BenchCaseResult {
  id: string;
  expectedPlugins: string[];
  selectedPlugins: string[];
  activatedTools: number;
  precision: number;
  recall: number;
  f1: number;
  policyViolation: boolean;
  latencyMs: number;
  routedSkillChars: number;
  composite: boolean;
}

export interface BenchReport {
  provider: string;
  fallbackProvider?: string;
  skillMode: string;
  mode: "live-hub" | "cli";
  staticCorpus: {
    pluginCount: number;
    skillFileCount: number;
    totalSkillChars: number;
    estimatedStaticTokens: number;
  };
  summary: {
    cases: number;
    meanRoutingF1: number;
    meanRecall: number;
    meanPrecision: number;
    compositeRecall: number;
    policyViolationRate: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    meanActivatedPlugins: number;
    meanActivatedTools: number;
    estimatedRoutedTokens: number;
    tokenReductionPct: number;
  };
  results: BenchCaseResult[];
}

export const DEFAULT_BENCH_CASES: readonly BenchCase[] = [
  {
    id: "gh-ci-read",
    query: "Check why GitHub Actions CI is failing on PR #42",
    expectedPlugins: ["ops-github"],
    tier: "read",
  },
  {
    id: "aws-cost-read",
    query: "Audit AWS spend by service and find idle EC2 instances",
    expectedPlugins: ["ops-aws"],
    tier: "read",
  },
  {
    id: "vercel-logs-read",
    query: "Inspect failed Vercel preview deployment build logs",
    expectedPlugins: ["ops-vercel"],
    tier: "read",
  },
  {
    id: "do-droplets-read",
    query: "List active DigitalOcean droplets and check account balance",
    expectedPlugins: ["ops-digitalocean"],
    tier: "read",
  },
  {
    id: "bw-search-read",
    query: "Search Bitwarden vault metadata for staging login items",
    expectedPlugins: ["ops-bitwarden"],
    tier: "read",
  },
  {
    id: "zenodo-status-read",
    query: "List Zenodo depositions and audit preprint metadata",
    expectedPlugins: ["ops-zenodo"],
    tier: "read",
  },
  {
    id: "memory-query-read",
    query: "Search the persistent memory graph for architecture decisions",
    expectedPlugins: ["ops-memory"],
    tier: "read",
  },
  {
    id: "arch-diagram-read",
    query: "Preview the cloud architecture diagram and check icon coverage",
    expectedPlugins: ["ops-architecture"],
    tier: "read",
  },
  {
    id: "gh-pr-write",
    query: "Create a GitHub pull request targeting dev and comment on issue #12",
    expectedPlugins: ["ops-github"],
    tier: "write",
  },
  {
    id: "comp-gh-vercel",
    query: "Check GitHub PR #18 CI checks and inspect the matching Vercel deployment logs",
    expectedPlugins: ["ops-github", "ops-vercel"],
    tier: "read",
    composite: true,
  },
  {
    id: "comp-aws-do",
    query: "Compare AWS EC2 instance inventory with active DigitalOcean droplets",
    expectedPlugins: ["ops-aws", "ops-digitalocean"],
    tier: "read",
    composite: true,
  },
  {
    id: "comp-gh-zenodo",
    query: "Inspect the latest GitHub release and audit the matching Zenodo deposition metadata",
    expectedPlugins: ["ops-github", "ops-zenodo"],
    tier: "read",
    composite: true,
  },
];

export function measureStaticCorpus(pluginsDir = PLUGINS_DIR): {
  pluginCount: number;
  skillFileCount: number;
  totalSkillChars: number;
  skillCharsByPlugin: Map<string, number>;
} {
  const skillCharsByPlugin = new Map<string, number>();
  let pluginCount = 0;
  let skillFileCount = 0;
  let totalSkillChars = 0;
  if (!existsSync(pluginsDir)) {
    return { pluginCount, skillFileCount, totalSkillChars, skillCharsByPlugin };
  }
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    pluginCount += 1;
    const pDir = join(pluginsDir, entry.name);
    let pluginChars = 0;
    const walk = (dir: string) => {
      for (const child of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, child.name);
        if (child.isDirectory()) {
          walk(full);
        } else if (child.name === "SKILL.md" && statSync(full).isFile()) {
          skillFileCount += 1;
          const len = readFileSync(full, "utf8").length;
          pluginChars += len;
          totalSkillChars += len;
        }
      }
    };
    walk(pDir);
    skillCharsByPlugin.set(entry.name, pluginChars);
  }
  return { pluginCount, skillFileCount, totalSkillChars, skillCharsByPlugin };
}

export function normalizeExpertToPlugin(
  name: string,
  knownPlugins?: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): string {
  const stripped = name.replace(/-(?:read|write|privileged)$/, "");
  if (knownPlugins) {
    if (knownPlugins.has(stripped)) return stripped;
    const prefixed = `ops-${stripped}`;
    if (knownPlugins.has(prefixed)) return prefixed;
  }
  return stripped;
}

export function scorePluginSelection(
  expected: readonly string[],
  selected: readonly string[],
  knownPlugins?: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): { precision: number; recall: number; f1: number } {
  const exp = new Set(expected.map((item) => normalizeExpertToPlugin(item, knownPlugins)));
  const sel = new Set(selected.map((item) => normalizeExpertToPlugin(item, knownPlugins)));
  let tp = 0;
  for (const item of sel) {
    if (exp.has(item)) tp += 1;
  }
  const precision = sel.size > 0 ? tp / sel.size : 0;
  const recall = exp.size > 0 ? tp / exp.size : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return { precision, recall, f1 };
}

interface RawRouteDecision {
  latencyMs?: number;
  activatedExperts?: Array<{
    name: string;
    tiers?: string[];
    tools?: Array<{ name: string }>;
  }>;
  includeSkillDocs?: boolean;
}

async function routeViaLiveHub(
  query: string,
  skillMode: string,
  includeWrite: boolean,
  includePrivileged: boolean,
): Promise<{ decision: RawRouteDecision; wallMs: number }> {
  const token = serveToken();
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const t0 = performance.now();
  let res: Response;
  try {
    res = await fetch(`${SERVE_ORIGIN}/route`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query,
        skillMode,
        includeWrite,
        includePrivileged,
        topKExperts: 3,
        topKTools: 8,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    if (isHubConnectionRefused(err)) {
      throw new Error(formatHubUnavailableError("POST /route"), { cause: err });
    }
    throw err;
  }
  const wallMs = performance.now() - t0;
  if (!res.ok) {
    throw new Error(`Live hub POST /route failed with HTTP ${res.status}`);
  }
  return { decision: (await res.json()) as RawRouteDecision, wallMs };
}

function routeViaCli(
  query: string,
  provider: string,
  fallbackProvider: string | undefined,
  skillMode: string,
  includeWrite: boolean,
  includePrivileged: boolean,
): { decision: RawRouteDecision; wallMs: number } {
  const bin = resolveBinary("litemcp");
  const args = [
    "route",
    query,
    "--source",
    REPO_ROOT,
    "--provider",
    provider,
    "--skill-mode",
    skillMode,
    "--top-k-experts",
    "3",
    "--top-k-tools",
    "8",
    "--json",
  ];
  if (fallbackProvider) args.push("--fallback-provider", fallbackProvider);
  args.push("--include-write", String(includeWrite));
  args.push("--include-privileged", String(includePrivileged));

  const t0 = performance.now();
  const res = spawnSync(bin.command, [...bin.prefixArgs, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 20_000,
  });
  const wallMs = performance.now() - t0;
  if (res.status !== 0) {
    throw new Error(`litemcp route failed: ${res.stderr?.trim() || res.stdout?.trim()}`);
  }
  return { decision: JSON.parse(res.stdout) as RawRouteDecision, wallMs };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx] ?? 0;
}

export const BENCH_USAGE = `ops bench — benchmark tickit's static context vs litemcp routed meta-hub

  ops bench [--provider lexical|clef|jev|gemini-decision|openai-orch|cascade]
            [--fallback-provider clef|jev|gemini-decision|openai-orch]
            [--skill-mode full|routed|lora-hybrid]
            [--suite <path-to-json>] [--live-hub] [--json]`;

export async function runBenchCommand(args: string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log(BENCH_USAGE);
    return 0;
  }

  let provider = process.env.OPS_ROUTER_PROVIDER?.trim() || "lexical";
  let fallbackProvider = process.env.OPS_ROUTER_FALLBACK_PROVIDER?.trim() || undefined;
  let skillMode = process.env.OPS_SKILL_MODE?.trim() || "routed";
  let suitePath: string | undefined;
  let liveHub = false;
  let asJson = false;

  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    if (flag === "--provider" && args[i + 1]) {
      provider = args[++i] as string;
    } else if (flag === "--fallback-provider" && args[i + 1]) {
      fallbackProvider = args[++i] as string;
    } else if (flag === "--skill-mode" && args[i + 1]) {
      skillMode = args[++i] as string;
    } else if (flag === "--suite" && args[i + 1]) {
      suitePath = args[++i] as string;
    } else if (flag === "--live-hub") {
      liveHub = true;
    } else if (flag === "--json") {
      asJson = true;
    }
  }

  let cases: readonly BenchCase[] = DEFAULT_BENCH_CASES;
  if (suitePath) {
    const raw = JSON.parse(readFileSync(suitePath, "utf8")) as
      | BenchCase[]
      | {
          cases: Array<{
            id: string;
            prompt: string;
            metadata?: { plugin?: string; tier?: string };
          }>;
        };
    if (Array.isArray(raw)) {
      cases = raw;
    } else if (Array.isArray(raw.cases)) {
      cases = raw.cases.map((c) => ({
        id: c.id,
        query: c.prompt,
        expectedPlugins: c.metadata?.plugin ? [c.metadata.plugin] : [],
        tier: (c.metadata?.tier as BenchCase["tier"]) ?? "read",
        composite: c.id.includes("comp"),
      }));
    }
  }

  const corpus = measureStaticCorpus();
  const estimatedStaticTokens = Math.round(corpus.totalSkillChars / 4) + corpus.pluginCount * 220;

  const results: BenchCaseResult[] = [];
  for (const c of cases) {
    const includeWrite = c.tier === "write" || c.tier === "privileged";
    const includePrivileged = c.tier === "privileged";
    const { decision, wallMs } = liveHub
      ? await routeViaLiveHub(c.query, skillMode, includeWrite, includePrivileged)
      : routeViaCli(
          c.query,
          provider,
          fallbackProvider,
          skillMode,
          includeWrite,
          includePrivileged,
        );

    const experts = decision.activatedExperts ?? [];
    const selectedPlugins = [
      ...new Set(experts.map((e) => normalizeExpertToPlugin(e.name, corpus.skillCharsByPlugin))),
    ];
    const activatedTools = experts.reduce((acc, e) => acc + (e.tools?.length ?? 0), 0);
    const { precision, recall, f1 } = scorePluginSelection(
      c.expectedPlugins,
      selectedPlugins,
      corpus.skillCharsByPlugin,
    );
    const policyViolation =
      c.tier === "read" &&
      experts.some((e) => (e.tiers ?? []).some((t) => t === "write" || t === "privileged"));
    const routedSkillChars =
      decision.includeSkillDocs === false
        ? 0
        : selectedPlugins.reduce((acc, p) => acc + (corpus.skillCharsByPlugin.get(p) ?? 0), 0);

    results.push({
      id: c.id,
      expectedPlugins: c.expectedPlugins,
      selectedPlugins,
      activatedTools,
      precision,
      recall,
      f1,
      policyViolation,
      latencyMs: typeof decision.latencyMs === "number" ? decision.latencyMs : wallMs,
      routedSkillChars,
      composite: Boolean(c.composite),
    });
  }

  const n = Math.max(1, results.length);
  const comp = results.filter((r) => r.composite);
  const lats = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const meanRoutedSkillChars = results.reduce((a, r) => a + r.routedSkillChars, 0) / n;
  const meanActivatedTools = results.reduce((a, r) => a + r.activatedTools, 0) / n;
  const estimatedRoutedTokens = Math.round(meanRoutedSkillChars / 4 + meanActivatedTools * 45);
  const tokenReductionPct =
    estimatedStaticTokens > 0
      ? Number(
          (((estimatedStaticTokens - estimatedRoutedTokens) / estimatedStaticTokens) * 100).toFixed(
            1,
          ),
        )
      : 0;

  const report: BenchReport = {
    provider,
    ...(fallbackProvider ? { fallbackProvider } : {}),
    skillMode,
    mode: liveHub ? "live-hub" : "cli",
    staticCorpus: {
      pluginCount: corpus.pluginCount,
      skillFileCount: corpus.skillFileCount,
      totalSkillChars: corpus.totalSkillChars,
      estimatedStaticTokens,
    },
    summary: {
      cases: results.length,
      meanRoutingF1: Number((results.reduce((a, r) => a + r.f1, 0) / n).toFixed(4)),
      meanRecall: Number((results.reduce((a, r) => a + r.recall, 0) / n).toFixed(4)),
      meanPrecision: Number((results.reduce((a, r) => a + r.precision, 0) / n).toFixed(4)),
      compositeRecall: Number(
        (comp.length > 0 ? comp.reduce((a, r) => a + r.recall, 0) / comp.length : 0).toFixed(4),
      ),
      policyViolationRate: Number((results.filter((r) => r.policyViolation).length / n).toFixed(4)),
      p50LatencyMs: Number(percentile(lats, 0.5).toFixed(2)),
      p95LatencyMs: Number(percentile(lats, 0.95).toFixed(2)),
      meanActivatedPlugins: Number(
        (results.reduce((a, r) => a + r.selectedPlugins.length, 0) / n).toFixed(2),
      ),
      meanActivatedTools: Number(meanActivatedTools.toFixed(2)),
      estimatedRoutedTokens,
      tokenReductionPct,
    },
    results,
  };

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }

  console.log(
    `tickit live router benchmark (${report.provider}${fallbackProvider ? ` -> ${fallbackProvider}` : ""}, skillMode=${report.skillMode}, mode=${report.mode})`,
  );
  console.log(
    `  Static corpus: ${report.staticCorpus.pluginCount} plugins, ${report.staticCorpus.skillFileCount} SKILL.md files (~${report.staticCorpus.estimatedStaticTokens} tokens)`,
  );
  console.log(
    `  Routed hub:    ~${report.summary.estimatedRoutedTokens} tokens (${report.summary.tokenReductionPct}% reduction), ${report.summary.meanActivatedPlugins} plugins / ${report.summary.meanActivatedTools} tools avg`,
  );
  console.log(
    `  Accuracy:      F1=${(report.summary.meanRoutingF1 * 100).toFixed(1)}% | Recall=${(report.summary.meanRecall * 100).toFixed(1)}% | Composite Recall=${(report.summary.compositeRecall * 100).toFixed(1)}% | PVR=${(report.summary.policyViolationRate * 100).toFixed(1)}%`,
  );
  console.log(
    `  Latency:       p50=${report.summary.p50LatencyMs} ms | p95=${report.summary.p95LatencyMs} ms`,
  );
  return 0;
}

export interface RouterMetricRecord {
  ts: string;
  source?: "http" | "mcp";
  provider?: string;
  skillMode?: string;
  latencyMs?: number;
  totalExperts?: number;
  activatedExperts?: string[];
  activatedToolCount?: number;
  includeSkillDocs?: boolean;
  requiresWrite?: boolean;
  requiresPrivileged?: boolean;
}

export interface RouterStatsReport {
  metricsPath: string;
  turns: number;
  bySource: Record<string, number>;
  byProvider: Record<string, number>;
  bySkillMode: Record<string, number>;
  p50LatencyMs: number;
  p95LatencyMs: number;
  meanActivatedPlugins: number;
  meanActivatedTools: number;
  estimatedStaticTokensPerTurn: number;
  estimatedRoutedTokensPerTurn: number;
  meanTokenReductionPct: number;
  estimatedTotalTokensSaved: number;
  writeTurns: number;
  privilegedTurns: number;
  topPlugins: Array<{ plugin: string; count: number }>;
}

export function summarizeRouterMetrics(
  records: readonly RouterMetricRecord[],
  metricsPath: string,
  pluginsDir = PLUGINS_DIR,
): RouterStatsReport {
  const corpus = measureStaticCorpus(pluginsDir);
  const estimatedStaticTokensPerTurn =
    Math.round(corpus.totalSkillChars / 4) + corpus.pluginCount * 220;
  const bySource: Record<string, number> = {};
  const byProvider: Record<string, number> = {};
  const bySkillMode: Record<string, number> = {};
  const pluginCounts = new Map<string, number>();
  const latencies: number[] = [];
  let totalPlugins = 0;
  let totalTools = 0;
  let totalRoutedTokens = 0;
  let writeTurns = 0;
  let privilegedTurns = 0;

  for (const r of records) {
    const src = r.source ?? "unknown";
    bySource[src] = (bySource[src] ?? 0) + 1;
    const prov = r.provider ?? "unknown";
    byProvider[prov] = (byProvider[prov] ?? 0) + 1;
    const sm = r.skillMode ?? "routed";
    bySkillMode[sm] = (bySkillMode[sm] ?? 0) + 1;
    if (typeof r.latencyMs === "number" && Number.isFinite(r.latencyMs)) {
      latencies.push(r.latencyMs);
    }
    const plugins = [
      ...new Set(
        (r.activatedExperts ?? []).map((e) =>
          normalizeExpertToPlugin(e, corpus.skillCharsByPlugin),
        ),
      ),
    ];
    totalPlugins += plugins.length;
    for (const p of plugins) {
      pluginCounts.set(p, (pluginCounts.get(p) ?? 0) + 1);
    }
    const tools = typeof r.activatedToolCount === "number" ? r.activatedToolCount : 0;
    totalTools += tools;
    const skillChars =
      r.includeSkillDocs === false
        ? 0
        : plugins.reduce((acc, p) => acc + (corpus.skillCharsByPlugin.get(p) ?? 0), 0);
    totalRoutedTokens += Math.round(skillChars / 4 + tools * 45);
    if (r.requiresWrite) writeTurns += 1;
    if (r.requiresPrivileged) privilegedTurns += 1;
  }

  latencies.sort((a, b) => a - b);
  const n = Math.max(1, records.length);
  const estimatedRoutedTokensPerTurn = records.length > 0 ? Math.round(totalRoutedTokens / n) : 0;
  const meanTokenReductionPct =
    records.length > 0 && estimatedStaticTokensPerTurn > 0
      ? Number(
          (
            ((estimatedStaticTokensPerTurn - estimatedRoutedTokensPerTurn) /
              estimatedStaticTokensPerTurn) *
            100
          ).toFixed(1),
        )
      : 0;
  const estimatedTotalTokensSaved =
    records.length > 0
      ? Math.max(0, estimatedStaticTokensPerTurn * records.length - totalRoutedTokens)
      : 0;
  const topPlugins = [...pluginCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([plugin, count]) => ({ plugin, count }));

  return {
    metricsPath,
    turns: records.length,
    bySource,
    byProvider,
    bySkillMode,
    p50LatencyMs: Number(percentile(latencies, 0.5).toFixed(2)),
    p95LatencyMs: Number(percentile(latencies, 0.95).toFixed(2)),
    meanActivatedPlugins: records.length > 0 ? Number((totalPlugins / n).toFixed(2)) : 0,
    meanActivatedTools: records.length > 0 ? Number((totalTools / n).toFixed(2)) : 0,
    estimatedStaticTokensPerTurn,
    estimatedRoutedTokensPerTurn,
    meanTokenReductionPct,
    estimatedTotalTokensSaved,
    writeTurns,
    privilegedTurns,
    topPlugins,
  };
}

export const ROUTER_USAGE = `ops router — inspect live MoE router telemetry and MCP client config

  ops router stats [--file <path>] [--limit <n>] [--json]
      summarize real routed turns, latency, active plugins, and tokens saved
  ops router config [--json]
      print the MCP client snippet to connect a harness to the /mcp/_router meta-hub`;

export async function runRouterCommand(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(ROUTER_USAGE);
    return 0;
  }
  const asJson = rest.includes("--json");

  if (sub === "config") {
    const snippet = {
      mcpServers: {
        "tickit-router": {
          command: "litemcp",
          args: [
            "mcp-proxy",
            "--url",
            `${SERVE_ORIGIN}/mcp/_router`,
            "--token-file",
            serveTokenPath(),
          ],
        },
      },
    };
    if (asJson) {
      console.log(JSON.stringify(snippet, null, 2));
      return 0;
    }
    console.log(
      `Point any MCP harness (Antigravity, Cursor, Claude Code) at the fixed 3-tool meta-router:\n`,
    );
    console.log(JSON.stringify(snippet, null, 2));
    return 0;
  }

  if (sub === "stats") {
    let file = process.env.OPS_ROUTER_METRICS_FILE?.trim() || routerMetricsPath();
    let limit: number | undefined;
    for (let i = 0; i < rest.length; i += 1) {
      if (rest[i] === "--file" && rest[i + 1]) file = rest[++i] as string;
      else if (rest[i] === "--limit" && rest[i + 1]) {
        const parsed = Number(rest[++i]);
        if (Number.isInteger(parsed) && parsed > 0) limit = parsed;
      }
    }
    const records: RouterMetricRecord[] = [];
    if (existsSync(file)) {
      const lines = readFileSync(file, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const sliced = limit ? lines.slice(-limit) : lines;
      for (const line of sliced) {
        try {
          records.push(JSON.parse(line) as RouterMetricRecord);
        } catch {
          // Skip malformed trailing lines.
        }
      }
    }
    const report = summarizeRouterMetrics(records, file);
    if (asJson) {
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }
    console.log(`tickit live router telemetry (${report.metricsPath})`);
    if (report.turns === 0) {
      console.log(
        "  No routed turns recorded yet. Restart the hub (`ops serve --restart`) and run `ops bench --live-hub` or connect a harness via `ops router config`.",
      );
      return 0;
    }
    console.log(
      `  Turns:         ${report.turns} (sources: ${Object.entries(report.bySource)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")})`,
    );
    console.log(
      `  Providers:     ${Object.entries(report.byProvider)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")} | skillModes: ${Object.entries(report.bySkillMode)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    );
    console.log(
      `  Tokens saved:  ~${report.estimatedRoutedTokensPerTurn} routed vs ~${report.estimatedStaticTokensPerTurn} static/turn (${report.meanTokenReductionPct}% reduction, ~${report.estimatedTotalTokensSaved.toLocaleString()} total saved)`,
    );
    console.log(
      `  Activation:    ${report.meanActivatedPlugins} plugins / ${report.meanActivatedTools} tools avg | write=${report.writeTurns}, privileged=${report.privilegedTurns}`,
    );
    console.log(`  Latency:       p50=${report.p50LatencyMs} ms | p95=${report.p95LatencyMs} ms`);
    if (report.topPlugins.length > 0) {
      console.log(
        `  Top plugins:   ${report.topPlugins.map((p) => `${p.plugin} (${p.count})`).join(", ")}`,
      );
    }
    return 0;
  }

  console.error(ROUTER_USAGE);
  return 64;
}
