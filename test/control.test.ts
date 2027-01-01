import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { loadConfig } from "../packages/core/config.ts";
import { callTool, makeContext, render, toolsForTier } from "../packages/core/mcp-server.ts";
import { ALWAYS_ON, suitePlugins } from "../packages/core/suite.ts";
import { ToolError } from "../plugins/ops-control/lib/core/schema-helpers.ts";
import control from "../plugins/ops-control/provider.ts";
import {
  boundSubmitReportResult,
  type FeedbackReport,
  type ListReportsResult,
  loadReportStore,
  MAX_ACTIVE_REPORTS,
  MAX_AUDIT_TAIL,
  MAX_LIST_REPORTS_CHARS,
  MAX_REPORT_RESPONSE_CHARS,
  MAX_REPORTS,
  reportsPath,
  saveReportStore,
  submitReport,
  UNTRUSTED_NOTICE,
} from "../plugins/ops-control/reports.ts";
import {
  compileArgsFor,
  defaultHarnessOutDir,
  mergeTickitMarketplace,
  removeTickitMarketplace,
} from "../scripts/install.ts";
import { REPO_ROOT } from "../scripts/lib.ts";
import { formatReportsReport } from "../scripts/ops.ts";

const ENV = [
  "OPS_HOME",
  "OPS_CONFIG",
  "OPS_AUDIT_DIR",
  "OPS_REVIEW_DIR",
  "OPS_PLUGINS_DIR",
  "OPS_MCP_TOKEN",
  "LITEMCP_HARNESS",
] as const;
let dir: string;
let pluginsDir: string;

function writeCanonicalPlugin(name: string, version: string, hasProvider = false): void {
  const root = join(pluginsDir, name);
  mkdirSync(join(root, ".litemcp"), { recursive: true });
  writeFileSync(join(root, ".litemcp", "plugin.json"), JSON.stringify({ name, version }));
  if (hasProvider) {
    writeFileSync(join(root, "provider.ts"), "export default {};\n");
  }
}

function call(name: string, args: Record<string, unknown> = {}): Record<string, unknown> {
  const t = control.tools.find((x) => x.name === name);
  assert.ok(t, name);
  const cfg = loadConfig({ reload: true });
  return t.run(args, makeContext(control, t, cfg)) as Record<string, unknown>;
}

async function callAsync(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const t = control.tools.find((x) => x.name === name);
  assert.ok(t, name);
  const cfg = loadConfig({ reload: true });
  return (await t.run(args, makeContext(control, t, cfg))) as Record<string, unknown>;
}

const config = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
const node = (script: string, ...args: string[]) =>
  execFileSync(process.execPath, [join(REPO_ROOT, "scripts", script), ...args], {
    env: { ...process.env, HOME: dir, USERPROFILE: dir },
    encoding: "utf8",
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-control-"));
  pluginsDir = join(dir, "plugins");
  mkdirSync(pluginsDir, { recursive: true });
  writeCanonicalPlugin("ops-core", "1.0.0");
  writeCanonicalPlugin("ops-control", "1.0.0", true);
  writeCanonicalPlugin("ops-github", "1.0.0", true);
  writeCanonicalPlugin("ops-latex", "1.0.0", true);

  process.env.OPS_HOME = dir;
  process.env.OPS_CONFIG = join(dir, "config.json");
  process.env.OPS_AUDIT_DIR = join(dir, "audit");
  process.env.OPS_REVIEW_DIR = join(dir, "review");
  process.env.OPS_PLUGINS_DIR = pluginsDir;
  // A token no running server accepts, so uninstall can't stop a real read hub.
  process.env.OPS_MCP_TOKEN = "test-token";
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ providers: { github: { allowPrivileged: false } }, review: { maxRounds: 1 } }),
  );
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const key of ENV) delete process.env[key];
  loadConfig({ reload: true });
});

describe("config errors", () => {
  it("don't quote the config source, which can hold credentials", () => {
    writeFileSync(join(dir, "config.json"), '{ "env": { "GH_TOKEN": ghp_secret } }');
    assert.throws(
      () => loadConfig({ reload: true }),
      (err: Error) => err.message.endsWith(": not valid JSON") && !err.message.includes("ghp_"),
    );
  });
});

describe("suite install and canonical discovery", () => {
  it("ops install sets up ~/.ops/ bin and token without Cursor hooks and uninstall removes them", () => {
    node("install.ts", "--no-user-env");
    node("install.ts", "--no-user-env");
    assert.ok(existsSync(join(dir, "serve.token")));
    assert.ok(existsSync(join(dir, "bin", "ops.cmd")));
    assert.ok(existsSync(join(dir, "bin", "ops")));
    assert.ok(!existsSync(join(dir, "cursor", "hooks.json")));

    node("install.ts", "--uninstall", "--no-user-env");
    assert.ok(!existsSync(join(dir, "bin", "ops.cmd")));
    assert.ok(!existsSync(join(dir, "bin", "ops")));
    assert.ok(!existsSync(join(dir, "serve.token")));
  });

  it("builds litemcp compile flags per harness target", () => {
    const tokenFile = join(dir, "serve.token");
    assert.deepEqual(compileArgsFor("antigravity", "/suite", "/out/ag", tokenFile), [
      "compile",
      "/suite",
      "--to",
      "antigravity",
      "--out",
      "/out/ag",
      "--bridge-self",
      "--multiplex",
      "--stdio-env-proxy",
      "--token-file",
      tokenFile,
      "--autostart-hub",
    ]);
    assert.deepEqual(compileArgsFor("cursor", "/suite", "/out/cur", tokenFile), [
      "compile",
      "/suite",
      "--to",
      "cursor",
      "--out",
      "/out/cur",
      "--bridge-self",
      "--multiplex",
    ]);
    assert.deepEqual(compileArgsFor("claude-code", "/suite", "/out/cc", tokenFile), [
      "compile",
      "/suite",
      "--to",
      "claude-code",
      "--out",
      "/out/cc",
      "--multiplex",
    ]);
    assert.deepEqual(compileArgsFor("codex", "/suite", "/out/codex", tokenFile), [
      "compile",
      "/suite",
      "--to",
      "codex",
      "--out",
      "/out/codex",
      "--bridge-self",
    ]);
    assert.ok(defaultHarnessOutDir("codex", "/home/u").endsWith(join(".codex", "tickit")));
  });

  it("merges Tickit Codex plugins without dropping other marketplace entries", () => {
    const result = mergeTickitMarketplace(
      {
        name: "old",
        plugins: [
          { name: "other", source: { source: "local", path: "./other" } },
          { name: "ops-control", source: { source: "local", path: "./stale" } },
        ],
      },
      ["ops-control", "ops-github"],
      "/home/u",
      "/home/u/.codex/tickit",
    );
    assert.deepEqual(result.plugins, [
      { name: "other", source: { source: "local", path: "./other" } },
      {
        name: "ops-control",
        source: { source: "local", path: "./.codex/tickit/ops-control" },
        policy: { installation: "INSTALLED_BY_DEFAULT", authentication: "ON_INSTALL" },
        category: "Productivity",
      },
      {
        name: "ops-github",
        source: { source: "local", path: "./.codex/tickit/ops-github" },
        policy: { installation: "INSTALLED_BY_DEFAULT", authentication: "ON_INSTALL" },
        category: "Productivity",
      },
    ]);
    assert.equal(result.name, "old");

    const crossDrive = mergeTickitMarketplace(
      {},
      ["ops-control"],
      "C:/Users/example",
      "D:/codex-plugins",
    );
    assert.equal(crossDrive.name, "tickit");
    assert.deepEqual(crossDrive.plugins[0]?.source, {
      source: "local",
      path: "D:/codex-plugins/ops-control",
    });

    const removed = removeTickitMarketplace(result, ["ops-control", "ops-github"]);
    assert.deepEqual(removed.plugins, [
      { name: "other", source: { source: "local", path: "./other" } },
    ]);
  });

  it("suitePlugins reads .litemcp/plugin.json and keeps always-on plugins enabled", () => {
    mkdirSync(join(pluginsDir, "not-a-plugin"), { recursive: true });
    const plugins = suitePlugins(pluginsDir, ["ops-latex", ...ALWAYS_ON]);
    assert.deepEqual(
      plugins.map((p) => ({ name: p.name, enabled: p.enabled, provider: p.provider })),
      [
        { name: "ops-control", enabled: true, provider: true },
        { name: "ops-core", enabled: true, provider: false },
        { name: "ops-github", enabled: true, provider: true },
        { name: "ops-latex", enabled: false, provider: true },
      ],
    );
  });
});

describe("ops-control tools", () => {
  it("status lists every plugin, host harness awareness, and read hub state", async () => {
    process.env.LITEMCP_HARNESS = "antigravity";
    const status = (await call("control_status")) as {
      harness: { active: string | null; compiled: { target: string; dir: string }[] };
      loader?: unknown;
      readServer: { url: string; running: boolean };
      plugins: { name: string; enabled: boolean; privileged?: boolean }[];
    };
    assert.equal(status.loader, undefined);
    assert.equal(status.harness.active, "antigravity");
    assert.ok(Array.isArray(status.harness.compiled));
    assert.equal(typeof status.readServer.running, "boolean");

    const github = status.plugins.find((p) => p.name === "ops-github");
    assert.deepEqual(github && { enabled: github.enabled, privileged: github.privileged }, {
      enabled: true,
      privileged: false,
    });
    assert.ok(status.plugins.some((p) => p.name === "ops-control"));
  });

  it("plugin_set edits only suite.disabledPlugins and refuses the always-on plugins", () => {
    const res = call("control_plugin_set", { plugin: "ops-latex", enabled: false }) as {
      disabledPlugins: string[];
      next: string;
    };
    assert.deepEqual(res.disabledPlugins, ["ops-latex"]);
    assert.match(res.next, /litemcp compile/);
    assert.deepEqual(config().suite.disabledPlugins, ["ops-latex"]);
    assert.equal(config().providers.github.allowPrivileged, false);
    call("control_plugin_set", { plugin: "ops-latex", enabled: true });
    assert.deepEqual(config().suite.disabledPlugins, []);
    assert.throws(() => call("control_plugin_set", { plugin: "ops-core", enabled: false }));
    assert.throws(() => call("control_plugin_set", { plugin: "ops-nope", enabled: false }));
  });

  it("privileged_set toggles allowPrivileged and protectedTags with typed confirmation", () => {
    assert.throws(
      () =>
        call("control_privileged_set", {
          provider: "github",
          allowPrivileged: true,
          confirm: "wrong",
        }),
      /Confirmation mismatch/,
    );
    assert.throws(
      () =>
        call("control_privileged_set", {
          provider: "nope",
          allowPrivileged: true,
          confirm: "privileged:nope:enable",
        }),
      /No provider named/,
    );

    const single = call("control_privileged_set", {
      provider: "github",
      allowPrivileged: true,
      confirm: "privileged:github:enable",
      protectedTags: ["prod", "production", "prod"],
    }) as {
      updated: string[];
      allowPrivileged: boolean;
      protectedTags: string[];
      privileged: Record<string, boolean>;
    };
    assert.deepEqual(single.updated, ["github"]);
    assert.equal(single.allowPrivileged, true);
    assert.deepEqual(single.protectedTags, ["prod", "production"]);
    assert.equal(single.privileged.github, true);
    assert.equal(config().providers.github.allowPrivileged, true);
    assert.deepEqual(config().providers.github.scope.protectedTags, ["prod", "production"]);

    const all = call("control_privileged_set", {
      provider: "all",
      allowPrivileged: true,
      confirm: "privileged:all:enable",
    }) as { updated: string[]; privileged: Record<string, boolean> };
    assert.ok(all.updated.includes("github"));
    assert.ok(all.updated.includes("latex"));
    assert.ok(!all.updated.includes("control"));
    assert.equal(config().providers.latex.allowPrivileged, true);

    call("control_privileged_set", {
      provider: "github",
      allowPrivileged: false,
      confirm: "privileged:github:disable",
    });
    assert.equal(config().providers.github.allowPrivileged, false);
  });

  it("review_set changes only the review keys passed", () => {
    call("control_review_set", { lens: "docs", lensEnabled: false, minChangedLines: 5 });
    assert.deepEqual(config().review, {
      maxRounds: 1,
      lenses: { docs: false },
      minChangedLines: 5,
    });
    assert.throws(() => call("control_review_set", { lens: "docs" }));
  });

  it("audit returns newest-first records matching the filters", () => {
    mkdirSync(join(dir, "audit"));
    const today = new Date().toISOString().slice(0, 10);
    writeFileSync(
      join(dir, "audit", `${today}.jsonl`),
      [
        { source: "hook", decision: "deny", command: "git push --force" },
        { source: "hook", decision: "allow", command: "git status" },
        { source: "mcp", tool: "github_whoami" },
        { source: "hook", decision: "deny", command: "rm -rf /" },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
    const { records } = call("control_audit", { days: 1, decision: "deny", limit: 10 }) as {
      records: { command: string }[];
    };
    assert.deepEqual(
      records.map((r) => r.command),
      ["rm -rf /", "git push --force"],
    );
  });

  it("reviews summarizes each conversation's lenses and requests", () => {
    mkdirSync(join(dir, "review"));
    writeFileSync(
      join(dir, "review", "c1.jsonl"),
      [
        { t: "edit", lens: "docs", file: "README.md", hints: [{}, {}] },
        { t: "edit", lens: "docs", file: "README.md", hints: [] },
        { t: "edit", lens: "security", file: "src/a.ts", hints: [] },
        { t: "request", message: "[ops-review] check this" },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n"),
    );
    const { conversations } = call("control_reviews", { limit: 5 }) as {
      conversations: Record<string, unknown>[];
    };
    assert.deepEqual(conversations[0]?.lenses, {
      docs: { files: 1, hints: 2 },
      security: { files: 1, hints: 0 },
    });
    assert.equal(conversations[0]?.requests, 1);
  });
});

describe("ops-control feedback reports", () => {
  function makeReport(id: string, overrides: Partial<FeedbackReport> = {}): FeedbackReport {
    return {
      id,
      fingerprint: `fp-${id}`,
      type: "bug",
      status: "open",
      severity: "medium",
      title: `Report ${id}`,
      summary: `Summary for ${id}`,
      occurrences: 1,
      createdAt: "2026-12-08T00:00:00.000Z",
      updatedAt: "2026-12-08T00:00:00.000Z",
      diagnostics: {
        capturedAt: "2026-12-08T00:00:00.000Z",
        suite: { root: "~/suite", branch: "dev", head: "abc1234" },
        harness: { active: null, compiled: [] },
        readServer: { url: "http://127.0.0.1:4848", running: false },
        pluginEnabled: null,
        nodeVersion: "24.0.0",
        recentAudit: [],
        driftHints: [],
      },
      ...overrides,
    };
  }

  it("persists sequential RPT IDs at 0o600 under OPS_HOME and redacts secrets and home paths", async () => {
    const ghSecret = `ghp_${"a".repeat(36)}`;
    const bearerSecret = `Bearer ${"x".repeat(24)}`;
    const urlSecret = "https://alice:topsecretpass@example.com/org/repo";
    const realHome = homedir();
    const fakeWinHome = "C:\\Users\\sampleuser\\work";
    const fakePosixHome = "/home/sampleuser/work";

    const first = await callAsync("control_report", {
      type: "bug",
      title: `Failure in ${realHome}/proj with ${ghSecret}`,
      summary: `Hit ${urlSecret} inside ${fakePosixHome}`,
      component: "ops-github",
      toolName: "github_pr_view",
      command: `curl -H "${bearerSecret}" ${fakeWinHome}`,
      error: `ENOENT: ${realHome}\\secret.txt token=${ghSecret}`,
      expected: "Clean result",
      actual: `Leaked ${fakePosixHome}`,
      suggestedFix: `Check ${realHome}`,
      severity: "high",
    });

    assert.equal(first.id, "RPT-0001");
    assert.equal(first.duplicate, false);
    assert.equal(first.status, "open");
    assert.equal(first.occurrences, 1);
    assert.equal(first.notice, UNTRUSTED_NOTICE);

    const second = await callAsync("control_report", {
      type: "feature_request",
      title: "Add JSON summary flag",
      summary: "Support machine-readable output",
      component: "ops-control",
    });
    assert.equal(second.id, "RPT-0002");

    const filePath = reportsPath();
    assert.equal(filePath, join(dir, "feedback", "reports.json"));
    assert.ok(existsSync(filePath));
    if (platform() !== "win32") {
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
    }

    const rawStore = readFileSync(filePath, "utf8");
    assert.equal(rawStore.includes(ghSecret), false);
    assert.equal(rawStore.includes("topsecretpass"), false);
    assert.equal(rawStore.includes("x".repeat(24)), false);
    assert.equal(rawStore.includes(realHome), false);
    assert.equal(rawStore.includes("sampleuser"), false);
    assert.match(rawStore, /\[REDACTED:github-token\]/);
    assert.match(rawStore, /\[REDACTED:bearer-token\]/);
    assert.match(rawStore, /\[REDACTED:url-credentials\]/);
    assert.match(rawStore, /~\/proj|~/);

    const store = loadReportStore();
    assert.equal(store.nextSeq, 3);
    assert.equal(store.reports.length, 2);
  });

  it("deduplicates active reports by normalized fingerprint and creates a new ID once resolved", async () => {
    const t1 = new Date("2026-12-08T10:00:00.000Z");
    const t2 = new Date("2026-12-08T10:05:00.000Z");
    const t3 = new Date("2026-12-08T10:10:00.000Z");
    const opts = {
      now: t1,
      home: dir,
      probeHealth: async () => ({ pid: 100, port: 4848, servers: ["ops-control_read"] }),
      nodeVersion: "24.0.0",
    };

    const r1 = await submitReport(
      {
        type: "bug",
        component: "ops-github",
        title: "PR view fails",
        toolName: "github_pr_view",
        command: "github_pr_view 12",
        summary: "Throws timeout error on large diff",
        error: "first error",
      },
      opts,
    );
    assert.equal(r1.id, "RPT-0001");
    assert.equal(r1.duplicate, false);
    assert.equal(r1.occurrences, 1);

    const dup = await submitReport(
      {
        type: "bug",
        component: " OPS-GITHUB ",
        title: "  pr   view   fails ",
        toolName: "GITHUB_PR_VIEW",
        command: "github_pr_view   12",
        summary: "Throws timeout error   on large diff",
        error: "refreshed error",
      },
      { ...opts, now: t2 },
    );
    assert.equal(dup.id, "RPT-0001");
    assert.equal(dup.duplicate, true);
    assert.equal(dup.occurrences, 2);

    const storedAfterDup = loadReportStore().reports[0];
    assert.equal(storedAfterDup?.updatedAt, t2.toISOString());
    assert.equal(storedAfterDup?.error, "refreshed error");

    call("control_report_update", { id: "RPT-0001", status: "resolved" });

    const r2 = await submitReport(
      {
        type: "bug",
        component: "ops-github",
        title: "PR view fails",
        toolName: "github_pr_view",
        command: "github_pr_view 12",
        summary: "Throws timeout error on large diff",
      },
      { ...opts, now: t3 },
    );
    assert.equal(r2.id, "RPT-0002");
    assert.equal(r2.duplicate, false);
    assert.equal(r2.occurrences, 1);
  });

  it("enforces MAX_ACTIVE_REPORTS cap and prunes oldest terminal reports past MAX_REPORTS", async () => {
    const activeReports = Array.from({ length: MAX_ACTIVE_REPORTS }, (_, i) =>
      makeReport(`RPT-${String(i + 1).padStart(4, "0")}`, { status: "open" }),
    );
    saveReportStore({ version: 1, nextSeq: MAX_ACTIVE_REPORTS + 1, reports: activeReports });

    await assert.rejects(
      () =>
        submitReport(
          { type: "bug", title: "Over active cap", summary: "Should fail when 100 active" },
          { home: dir, probeHealth: async () => undefined },
        ),
      (err: unknown) =>
        err instanceof ToolError && /Active feedback report cap \(100\)/.test(err.message),
    );

    const mixedReports = Array.from({ length: MAX_REPORTS }, (_, i) => {
      const seq = i + 1;
      const isActive = seq <= 3;
      return makeReport(`RPT-${String(seq).padStart(4, "0")}`, {
        status: isActive ? "open" : "resolved",
        updatedAt: `2026-12-08T${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}:00.000Z`,
      });
    });
    saveReportStore({ version: 1, nextSeq: MAX_REPORTS + 1, reports: mixedReports });

    const created = await submitReport(
      { type: "bug", title: "Prune oldest resolved", summary: "Keeps store bounded to 200" },
      {
        home: dir,
        now: new Date("2026-12-08T12:00:00.000Z"),
        probeHealth: async () => undefined,
      },
    );
    assert.equal(created.id, `RPT-${String(MAX_REPORTS + 1).padStart(4, "0")}`);

    const afterPrune = loadReportStore();
    assert.equal(afterPrune.reports.length, MAX_REPORTS);
    assert.equal(
      afterPrune.reports.some((r) => r.id === "RPT-0004"),
      false,
    );
    assert.equal(
      afterPrune.reports.some((r) => r.id === "RPT-0001"),
      true,
    );
    assert.equal(
      afterPrune.reports.some((r) => r.id === created.id),
      true,
    );
  });

  it("captures bounded sanitized recentAudit tail and deterministic driftHints", async () => {
    mkdirSync(join(dir, "audit"), { recursive: true });
    const now = new Date("2026-12-08T14:00:00.000Z");
    const today = now.toISOString().slice(0, 10);
    const ghSecret = `ghp_${"b".repeat(36)}`;
    const lines: string[] = [];
    for (let i = 1; i <= MAX_AUDIT_TAIL + 4; i += 1) {
      lines.push(
        JSON.stringify({
          seq: i,
          source: "hook",
          decision: i === MAX_AUDIT_TAIL + 4 ? "deny" : "allow",
          command:
            i === MAX_AUDIT_TAIL + 4
              ? `gh pr list --token ${ghSecret} ${dir} ${"z".repeat(260)}`
              : `echo step-${i}`,
        }),
      );
    }
    lines.push("{broken-json-line");
    writeFileSync(join(dir, "audit", `${today}.jsonl`), lines.join("\n"));

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        suite: { disabledPlugins: ["ops-latex"] },
        providers: { github: { allowPrivileged: false } },
      }),
    );
    const cfg = loadConfig({ reload: true });

    const bundleDir = join(dir, ".gemini", "config", "plugins", "ops-control");
    mkdirSync(bundleDir, { recursive: true });

    const result = await submitReport(
      {
        type: "mcp_down",
        component: "ops-latex",
        title: "Stale server and blocked gh CLI",
        summary: "Cannot run latex or gh pr view",
        command: "gh pr list",
        error: "tool github_pr_list is not enabled for server ops-github_ops-github-read",
      },
      {
        cfg,
        env: { ...process.env, LITEMCP_HARNESS: "antigravity" },
        home: dir,
        pluginsDir,
        now,
        nodeVersion: "24.0.0",
        probeHealth: async () => undefined,
      },
    );

    assert.equal(result.diagnostics.recentAudit.length, MAX_AUDIT_TAIL);
    assert.equal(result.diagnostics.recentAudit[0]?.seq, 5);
    const lastAudit = result.diagnostics.recentAudit[MAX_AUDIT_TAIL - 1];
    assert.equal(lastAudit?.seq, MAX_AUDIT_TAIL + 4);
    assert.equal(typeof lastAudit?.command, "string");
    const auditCmd = String(lastAudit?.command ?? "");
    assert.equal(auditCmd.includes(ghSecret), false);
    assert.equal(auditCmd.includes(dir), false);
    assert.match(auditCmd, /\[REDACTED:github-token\]/);
    assert.match(auditCmd, /~/);
    assert.match(auditCmd, /…\[truncated /);

    assert.equal(result.diagnostics.pluginEnabled, false);
    assert.equal(result.diagnostics.readServer.running, false);
    assert.ok(result.driftHints.some((h) => /Shared read hub .* is down/.test(h)));
    assert.ok(result.driftHints.some((h) => /Plugin "ops-latex" is disabled/.test(h)));
    assert.ok(result.driftHints.some((h) => /gh-use-mcp/.test(h)));
    assert.ok(result.driftHints.some((h) => /ops-<id>_ops-<id>-\*/.test(h)));

    // Even without `gh` in report fields, a recentAudit entry mentioning `gh` triggers the hint.
    const auditOnly = await submitReport(
      {
        type: "bug",
        component: "ops-github",
        title: "Follow-up without gh text",
        summary: "Audit tail still holds the blocked gh call",
      },
      {
        cfg,
        env: { ...process.env, LITEMCP_HARNESS: "antigravity" },
        home: dir,
        pluginsDir,
        now,
        nodeVersion: "24.0.0",
        probeHealth: async () => ({ pid: 42, port: 4848, servers: ["ops-github_read"] }),
      },
    );
    assert.ok(auditOnly.driftHints.some((h) => /gh-use-mcp/.test(h)));

    rmSync(join(dir, "audit", `${today}.jsonl`));
    const clean = await submitReport(
      {
        type: "bug",
        component: "ops-github",
        title: "Clean environment check",
        summary: "Hub up, plugin enabled, bundle present",
      },
      {
        cfg,
        env: { ...process.env, LITEMCP_HARNESS: "antigravity" },
        home: dir,
        pluginsDir,
        now,
        nodeVersion: "24.0.0",
        probeHealth: async () => ({ pid: 42, port: 4848, servers: ["ops-github_read"] }),
      },
    );
    assert.equal(clean.diagnostics.pluginEnabled, true);
    assert.equal(clean.diagnostics.readServer.running, true);
    assert.deepEqual(clean.driftHints, []);
  });

  it("lists reports filtered by status, type, component, and limit sorted active-first then newest-first", () => {
    saveReportStore({
      version: 1,
      nextSeq: 6,
      reports: [
        makeReport("RPT-0001", {
          status: "resolved",
          type: "bug",
          component: "ops-github",
          updatedAt: "2026-12-08T15:00:00.000Z",
        }),
        makeReport("RPT-0002", {
          status: "open",
          type: "bug",
          component: "ops-github",
          updatedAt: "2026-12-08T11:00:00.000Z",
        }),
        makeReport("RPT-0003", {
          status: "triaged",
          type: "bug",
          component: "ops-github",
          updatedAt: "2026-12-08T13:00:00.000Z",
        }),
        makeReport("RPT-0004", {
          status: "in_progress",
          type: "feature_request",
          component: "ops-control",
          updatedAt: "2026-12-08T14:00:00.000Z",
        }),
        makeReport("RPT-0005", {
          status: "wontfix",
          type: "bug",
          component: "ops-latex",
          updatedAt: "2026-12-08T12:00:00.000Z",
        }),
      ],
    });

    const all = call("control_reports") as {
      total: number;
      count: number;
      reports: FeedbackReport[];
      notice: string;
    };
    assert.equal(all.notice, UNTRUSTED_NOTICE);
    assert.match(all.notice, /untrusted/i);
    assert.equal(all.total, 5);
    assert.deepEqual(
      all.reports.map((r) => r.id),
      ["RPT-0004", "RPT-0003", "RPT-0002", "RPT-0001", "RPT-0005"],
    );

    const activeBugs = call("control_reports", {
      status: "active",
      type: "bug",
      component: "OPS-GITHUB",
      limit: 1,
    }) as { total: number; count: number; reports: FeedbackReport[] };
    assert.equal(activeBugs.total, 2);
    assert.equal(activeBugs.count, 1);
    assert.equal(activeBugs.reports[0]?.id, "RPT-0003");

    const triagedOnly = call("control_reports", { status: "triaged" }) as {
      reports: FeedbackReport[];
    };
    assert.deepEqual(
      triagedOnly.reports.map((r) => r.id),
      ["RPT-0003"],
    );
  });

  it("updates report lifecycle open -> triaged -> resolved, attaches links, and rejects unknown IDs", () => {
    saveReportStore({
      version: 1,
      nextSeq: 2,
      reports: [makeReport("RPT-0001", { status: "open" })],
    });

    const triaged = call("control_report_update", {
      id: "RPT-0001",
      status: "triaged",
      disposition: "code_fix",
      githubIssueNumber: 201,
      githubIssueUrl: "https://github.com/example/tickit/issues/201",
      resolutionNote: `Investigating ${homedir()}/repo`,
    }) as { report: FeedbackReport; notice: string };
    assert.equal(triaged.notice, UNTRUSTED_NOTICE);
    assert.equal(triaged.report.status, "triaged");
    assert.equal(triaged.report.disposition, "code_fix");
    assert.equal(triaged.report.githubIssueNumber, 201);
    assert.equal(triaged.report.githubIssueUrl, "https://github.com/example/tickit/issues/201");
    assert.equal(triaged.report.resolvedAt, undefined);
    assert.equal(triaged.report.resolutionNote, "Investigating ~/repo");

    const resolved = call("control_report_update", {
      id: "RPT-0001",
      status: "resolved",
      prUrl: "https://github.com/example/tickit/pull/202",
      fixCommit: "abcdef1",
      resolutionNote: "Fixed and merged",
    }) as { report: FeedbackReport };
    assert.equal(resolved.report.status, "resolved");
    assert.equal(resolved.report.prUrl, "https://github.com/example/tickit/pull/202");
    assert.equal(resolved.report.fixCommit, "abcdef1");
    assert.ok(resolved.report.resolvedAt);

    assert.throws(
      () => call("control_report_update", { id: "RPT-9999", status: "triaged" }),
      (err: unknown) =>
        err instanceof ToolError && /Unknown report ID "RPT-9999"/.test(err.message),
    );
  });

  it("formats ops reports output via formatReportsReport across empty and populated stores", () => {
    const empty = formatReportsReport();
    assert.equal(empty.json.count, 0);
    assert.equal(empty.json.notice, UNTRUSTED_NOTICE);
    assert.match(empty.lines.join("\n"), /no matching reports/);

    saveReportStore({
      version: 1,
      nextSeq: 3,
      reports: [
        makeReport("RPT-0001", {
          status: "triaged",
          type: "bug",
          component: "ops-github",
          occurrences: 3,
          title: "PR list fails",
          disposition: "code_fix",
          githubIssueNumber: 205,
          prUrl: "https://github.com/example/tickit/pull/206",
          updatedAt: "2026-12-08T15:00:00.000Z",
        }),
        makeReport("RPT-0002", {
          status: "resolved",
          type: "feature_request",
          component: "ops-control",
          title: "Resolved item",
          updatedAt: "2026-12-08T14:00:00.000Z",
        }),
      ],
    });

    const filtered = formatReportsReport({ status: "active", component: "ops-github" });
    assert.equal(filtered.json.count, 1);
    assert.equal(filtered.json.total, 1);
    const out = filtered.lines.join("\n");
    assert.match(out, /RPT-0001\s+triaged\s+bug\s+ops-github\s+x3\s+PR list fails/);
    assert.match(out, /code_fix \| #205 \| https:\/\/github\.com\/example\/tickit\/pull\/206/);
    assert.match(out, /store\s+.*\(1\/1\)/);
  });

  it("always returns compact, valid, bounded JSON from control_report even with huge diagnostics", async () => {
    mkdirSync(join(dir, "audit"), { recursive: true });
    const now = new Date("2026-12-08T16:00:00.000Z");
    const today = now.toISOString().slice(0, 10);
    const hugeArgs = Object.fromEntries(
      Array.from({ length: 80 }, (_, k) => [
        `field_${k}`,
        { nested: Array.from({ length: 30 }, (_, j) => `value-${k}-${j}-${"x".repeat(400)}`) },
      ]),
    );
    const auditLines = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({
        seq: i + 1,
        source: "mcp",
        server: "ops-control-read",
        tool: "control_report",
        ok: false,
        error: `ECONNREFUSED 127.0.0.1:47821 ${"e".repeat(600)}`,
        args: hugeArgs,
        result: "r".repeat(2000),
      }),
    );
    writeFileSync(join(dir, "audit", `${today}.jsonl`), auditLines.join("\n"));

    const res = await submitReport(
      {
        type: "mcp_down",
        component: "ops-models",
        toolName: "models_route",
        title: "Read hub unavailable on resumed session",
        summary: `Hit ECONNREFUSED calling models_route ${"s".repeat(1500)}`,
        error: `connect ECONNREFUSED 127.0.0.1:47821 ${"d".repeat(1500)}`,
      },
      {
        home: dir,
        pluginsDir,
        now,
        nodeVersion: "24.0.0",
        probeHealth: async () => ({
          pid: 999,
          port: 47821,
          servers: Array.from({ length: 200 }, (_, i) => `ops-server-${i}-${"n".repeat(40)}`),
        }),
      },
    );

    const serialized = JSON.stringify(res, null, 2);
    assert.ok(
      serialized.length <= MAX_REPORT_RESPONSE_CHARS,
      `expected <= ${MAX_REPORT_RESPONSE_CHARS} chars, got ${serialized.length}`,
    );
    const reparsed = JSON.parse(serialized) as typeof res;
    assert.equal(reparsed.id, "RPT-0001");
    assert.equal(reparsed.status, "open");
    assert.equal(reparsed.occurrences, 1);
    assert.equal(reparsed.notice, UNTRUSTED_NOTICE);
    assert.ok(
      reparsed.driftHints.some((h) => /ECONNREFUSED.*resumed session|ops serve --restart/i.test(h)),
    );

    // Even under a tight explicit budget, boundSubmitReportResult produces valid JSON with key fields.
    const tight = boundSubmitReportResult(
      {
        ...res,
        driftHints: Array.from({ length: 25 }, (_, i) => `Hint #${i}: ${"h".repeat(500)}`),
      },
      1200,
    );
    const tightJson = JSON.stringify(tight, null, 2);
    assert.ok(tightJson.length <= 1200, `expected <= 1200 chars, got ${tightJson.length}`);
    const parsedTight = JSON.parse(tightJson) as typeof tight;
    assert.equal(parsedTight.id, "RPT-0001");
    assert.equal(parsedTight.status, "open");
    assert.equal(parsedTight.occurrences, 1);
    assert.ok(Array.isArray(parsedTight.driftHints));
  });

  it("suitePlugins discovers compiled harness ops-* manifests while ignoring third-party plugins", () => {
    const tmp = mkdtempSync(join(tmpdir(), "tickit-compiled-suite-"));
    try {
      mkdirSync(join(tmp, "ops-google"), { recursive: true });
      writeFileSync(
        join(tmp, "ops-google", "plugin.json"),
        JSON.stringify({ name: "ops-google", version: "1.13.0" }),
      );
      writeFileSync(join(tmp, "ops-google", "provider.ts"), "export default {};\n");

      mkdirSync(join(tmp, "ops-github", ".codex-plugin"), { recursive: true });
      writeFileSync(
        join(tmp, "ops-github", ".codex-plugin", "plugin.json"),
        JSON.stringify({ name: "ops-github", version: "1.13.0" }),
      );
      writeFileSync(join(tmp, "ops-github", "provider.ts"), "export default {};\n");

      // Third-party plugin in the same compiled directory (e.g. ~/.gemini/config/plugins/figma)
      mkdirSync(join(tmp, "figma"), { recursive: true });
      writeFileSync(
        join(tmp, "figma", "plugin.json"),
        JSON.stringify({ name: "figma", version: "2.0.0" }),
      );

      const found = suitePlugins(tmp, []);
      assert.deepEqual(
        found.map((p) => ({ name: p.name, version: p.version, provider: p.provider })),
        [
          { name: "ops-github", version: "1.13.0", provider: true },
          { name: "ops-google", version: "1.13.0", provider: true },
        ],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("populates caller metadata, infers harness without env vars, and flags disabled privileged tools (RPT-0059)", async () => {
    const cfg = loadConfig({ reload: true });
    const now = new Date("2026-12-23T16:00:00.000Z");

    const fromClientInfo = await submitReport(
      {
        type: "feature_request",
        component: "ops-digitalocean",
        title: "Add digitalocean_droplet_delete tool",
        summary: "Need droplet destroy to stop GPU droplet billing.",
        workspace: "example/genoformer",
        model: "gemini-pro",
      },
      {
        cfg,
        env: {},
        home: dir,
        pluginsDir: join(REPO_ROOT, "plugins"),
        now,
        clientInfo: { name: "Antigravity", version: "1.4.0" },
        probeHealth: async () => ({ pid: 10, port: 47821, servers: ["digitalocean"] }),
      },
    );

    assert.equal(fromClientInfo.diagnostics.harness.active, "antigravity");
    assert.deepEqual(fromClientInfo.diagnostics.caller, {
      harness: "antigravity",
      clientName: "Antigravity",
      clientVersion: "1.4.0",
      workspace: "example/genoformer",
      model: "gemini-pro",
    });
    assert.ok(
      fromClientInfo.driftHints.some(
        (h) =>
          h.includes("digitalocean_droplet_delete") &&
          h.includes("control_privileged_set") &&
          h.includes("privileged:digitalocean:enable"),
      ),
      `Expected disabled-privileged driftHint, got: ${JSON.stringify(fromClientInfo.driftHints)}`,
    );

    // Falls back to audit-tail harness inference when neither env nor clientInfo is present.
    mkdirSync(join(dir, "audit"), { recursive: true });
    writeFileSync(
      join(dir, "audit", `${now.toISOString().slice(0, 10)}.jsonl`),
      `${JSON.stringify({ source: "hook", harness: "codex", event: "beforeShell", decision: "deny" })}\n`,
    );
    const fromAudit = await submitReport(
      {
        type: "bug",
        component: "ops-core",
        title: "Shell policy check without env vars",
        summary: "Verifies fallback harness inference from recent audit entries.",
      },
      {
        cfg,
        env: {},
        home: dir,
        pluginsDir,
        now,
        probeHealth: async () => ({ pid: 10, port: 47821, servers: ["control"] }),
      },
    );
    assert.equal(fromAudit.diagnostics.harness.active, "codex");
  });

  it("supports id, ids, and offset pagination and enforces the 55,000-char valid JSON budget (RPT-0124)", async () => {
    const readTools = toolsForTier(control, "read");
    const callValidated = async (args: Record<string, unknown>) =>
      (await callTool(
        control,
        readTools,
        "control_reports",
        args,
        loadConfig({ reload: true }),
      )) as ListReportsResult;

    const makeHeavyAudit = (reportIndex: number, entries: number, payloadChars: number) =>
      Array.from({ length: entries }, (_, j) => ({
        seq: j + 1,
        source: "mcp",
        server: "ops-github-read",
        tool: "github_pr_checks",
        ok: true,
        detail: `rpt-${reportIndex}-entry-${j}-${"a".repeat(payloadChars)}`,
      }));

    // 12 open reports, each ~7,500 pretty-JSON chars with diagnostics (~90,000 chars total > 55,000).
    const heavyReports = Array.from({ length: 12 }, (_, idx) => {
      const n = idx + 1;
      const id = `RPT-${String(110 + n).padStart(4, "0")}`;
      return makeReport(id, {
        status: "open",
        component: n % 2 === 0 ? "ops-control" : "ops-core",
        updatedAt: `2026-12-30T12:${String(n).padStart(2, "0")}:00.000Z`,
        diagnostics: {
          capturedAt: `2026-12-30T12:${String(n).padStart(2, "0")}:00.000Z`,
          suite: { root: "~/tickit", branch: "dev", head: "abcdef1" },
          harness: { active: "codex", compiled: [{ target: "codex", dir: "~/.codex/tickit" }] },
          readServer: {
            url: "http://127.0.0.1:47821",
            running: true,
            pid: 1234,
            port: 47821,
            servers: ["control", "github", "msgraph"],
          },
          pluginEnabled: true,
          nodeVersion: "24.0.0",
          recentAudit: makeHeavyAudit(n, 10, 550),
          driftHints: [],
        },
      });
    });
    saveReportStore({ version: 1, nextSeq: 130, reports: heavyReports });

    // 1. Single `id` lookup with full diagnostics without scanning others.
    const single = await callValidated({ id: "RPT-0115", includeDiagnostics: true });
    assert.equal(single.total, 1);
    assert.equal(single.offset, 0);
    assert.equal(single.count, 1);
    assert.equal(single.hasMore, false);
    assert.equal(single.nextOffset, null);
    assert.equal(single.reports[0]?.id, "RPT-0115");
    assert.ok("diagnostics" in (single.reports[0] ?? {}));
    assert.equal((single.reports[0] as FeedbackReport).diagnostics.recentAudit.length, 10);

    // Unknown `id` returns empty valid page cleanly.
    const missing = await callValidated({ id: "RPT-9999", includeDiagnostics: true });
    assert.equal(missing.total, 0);
    assert.equal(missing.count, 0);
    assert.equal(missing.hasMore, false);
    assert.equal(missing.nextOffset, null);
    assert.deepEqual(missing.reports, []);

    // 2. `ids` array lookup preserves active-first / newest-first ordering.
    const multi = await callValidated({
      ids: ["RPT-0112", "RPT-0120", "RPT-9999"],
      includeDiagnostics: false,
    });
    assert.equal(multi.total, 2);
    assert.equal(multi.count, 2);
    assert.equal(multi.hasMore, false);
    assert.equal(multi.nextOffset, null);
    assert.deepEqual(
      multi.reports.map((r) => r.id),
      ["RPT-0120", "RPT-0112"],
    );

    // 3. `includeDiagnostics: true` across all 12 heavy reports stops cleanly before 55,000 chars
    // and paginates via `nextOffset` without dropping or duplicating any report.
    const collectedIds: string[] = [];
    let cursor: number | null = 0;
    let pages = 0;
    while (cursor !== null) {
      pages += 1;
      const page = await callValidated({
        status: "open",
        includeDiagnostics: true,
        offset: cursor,
        limit: 15,
      });
      const pretty = JSON.stringify(page, null, 2);
      assert.ok(
        pretty.length < MAX_LIST_REPORTS_CHARS,
        `page ${pages} pretty JSON length ${pretty.length} must be < ${MAX_LIST_REPORTS_CHARS}`,
      );
      // Verify MCP server render() at 60,000 chars produces 100% parseable JSON (never mid-JSON truncated).
      const rendered = render(page, 60_000);
      const parsedRendered = JSON.parse(rendered) as ListReportsResult;
      assert.equal(parsedRendered.count, page.reports.length);
      assert.ok(page.count >= 1);
      collectedIds.push(...page.reports.map((r) => r.id));
      cursor = page.hasMore ? page.nextOffset : null;
    }
    assert.ok(pages >= 2, `expected multi-page split under 55k budget, got ${pages} page(s)`);
    assert.equal(collectedIds.length, 12);
    assert.equal(new Set(collectedIds).size, 12);

    // 4. Explicit `offset` + `limit` pagination without budget pressure.
    const slicePage = await callValidated({ offset: 4, limit: 3 });
    assert.equal(slicePage.total, 12);
    assert.equal(slicePage.offset, 4);
    assert.equal(slicePage.count, 3);
    assert.equal(slicePage.hasMore, true);
    assert.equal(slicePage.nextOffset, 7);

    // 5. Single huge report (> 55,000 chars alone) trims `diagnostics.recentAudit` cleanly
    // with `recentAuditTruncated: true` and still returns valid JSON < 55,000 chars.
    const monster = makeReport("RPT-0200", {
      status: "open",
      updatedAt: "2026-12-30T15:00:00.000Z",
      diagnostics: {
        capturedAt: "2026-12-30T15:00:00.000Z",
        suite: { root: "~/tickit", branch: "dev", head: "abcdef1" },
        harness: { active: "codex", compiled: [] },
        readServer: { url: "http://127.0.0.1:47821", running: true },
        pluginEnabled: true,
        nodeVersion: "24.0.0",
        recentAudit: makeHeavyAudit(200, 30, 2500),
        driftHints: [],
      },
    });
    saveReportStore({ version: 1, nextSeq: 201, reports: [monster, ...heavyReports.slice(0, 2)] });

    const monsterPage = await callValidated({
      status: "open",
      includeDiagnostics: true,
      limit: 10,
    });
    const monsterPretty = JSON.stringify(monsterPage, null, 2);
    assert.ok(
      monsterPretty.length < MAX_LIST_REPORTS_CHARS,
      `monster page length ${monsterPretty.length} must be < ${MAX_LIST_REPORTS_CHARS}`,
    );
    const reparsedMonster = JSON.parse(render(monsterPage, 60_000)) as ListReportsResult;
    assert.equal(reparsedMonster.count, 1);
    assert.equal(reparsedMonster.hasMore, true);
    assert.equal(reparsedMonster.nextOffset, 1);
    const firstMonster = reparsedMonster.reports[0] as FeedbackReport;
    assert.equal(firstMonster.id, "RPT-0200");
    assert.equal(firstMonster.diagnostics.recentAuditTruncated, true);
    assert.ok(firstMonster.diagnostics.recentAudit.length < 30);

    // Schema validation rejects invalid id, invalid ids item, >50 ids, and negative offset.
    await assert.rejects(() => callValidated({ id: "BAD" }), /invalid format/);
    await assert.rejects(() => callValidated({ ids: ["RPT-0001", "BAD"] }), /invalid format/);
    await assert.rejects(
      () =>
        callValidated({
          ids: Array.from({ length: 51 }, (_, i) => `RPT-${String(i + 1).padStart(4, "0")}`),
        }),
      /at most 50 items/,
    );
    await assert.rejects(() => callValidated({ offset: -1 }), /must be >= 0/);
  });

  it("emits driftHints distinguishing Codex Windows host policy cleanup blocks and worktree GIT_CONFIG_COUNT failures (RPT-0126, RPT-0128)", async () => {
    const codexCleanup = (await call("control_report", {
      type: "feature_request",
      title: "Codex Windows policy block on temporary test cleanup",
      summary:
        "A Codex host process policy rejected a combined command with Remove-Item recursive cleanup of a stopped temporary local test folder.",
      harness: "codex",
    })) as { driftHints: string[] };
    assert.ok(
      codexCleanup.driftHints.some(
        (h) => h.includes("ops-core [<rule-id>]") && h.includes("ops temp clean"),
      ),
      `expected Codex host policy driftHint, got: ${JSON.stringify(codexCleanup.driftHints)}`,
    );

    const gitCheckAttr = (await call("control_report", {
      type: "bug",
      title: "git check-attr 128 in check-added-large-files worktree",
      summary:
        "git check-attr fails with exit 128 inside check-added-large-files in a linked worktree when GIT_CONFIG_COUNT is exported.",
      harness: "codex",
    })) as { driftHints: string[] };
    assert.ok(
      gitCheckAttr.driftHints.some(
        (h) => h.includes("GIT_CONFIG_COUNT") && h.includes("ops doctor"),
      ),
      `expected GIT_CONFIG_COUNT driftHint, got: ${JSON.stringify(gitCheckAttr.driftHints)}`,
    );

    const codexDesktopFixture = (await call("control_report", {
      type: "guardrail_false_positive",
      title: "Isolated desktop fixture launch denied by policy",
      summary:
        "Windows host policy rejected a hidden test app launch with temporary profile, loopback fixture, and disposable registry value. No ops-core rule id was displayed.",
      harness: "codex",
    })) as { driftHints: string[] };
    assert.ok(
      codexDesktopFixture.driftHints.some(
        (h) => h.includes("ops-core [<rule-id>]") && h.includes("cargo test"),
      ),
      `expected Codex desktop fixture driftHint, got: ${JSON.stringify(codexDesktopFixture.driftHints)}`,
    );
  });
});
