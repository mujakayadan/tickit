import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  measureStaticCorpus,
  normalizeExpertToPlugin,
  scorePluginSelection,
  summarizeRouterMetrics,
} from "../scripts/bench.ts";
import { serveCommandArgs } from "../scripts/serve-client.ts";

describe("serveCommandArgs router forwarding", () => {
  it("forwards optional router and skill-mode env vars to litemcp serve", () => {
    const args = serveCommandArgs("/repo", "/tmp/serve.token", {
      OPS_ROUTER_PROVIDER: "cascade",
      OPS_ROUTER_FALLBACK_PROVIDER: "jev",
      OPS_ROUTER_CASCADE_THRESHOLD: "0.8",
      OPS_ROUTER_CASCADE_MARGIN: "0.18",
      OPS_SKILL_MODE: "lora-hybrid",
      OPS_ADAPTER_HINT: "skill-lora-rl",
    });
    assert.ok(args.includes("--provider"));
    assert.equal(args[args.indexOf("--provider") + 1], "cascade");
    assert.equal(args[args.indexOf("--fallback-provider") + 1], "jev");
    assert.equal(args[args.indexOf("--cascade-threshold") + 1], "0.8");
    assert.equal(args[args.indexOf("--cascade-margin") + 1], "0.18");
    assert.equal(args[args.indexOf("--skill-mode") + 1], "lora-hybrid");
    assert.equal(args[args.indexOf("--adapter-hint") + 1], "skill-lora-rl");
    assert.ok(args.includes("--metrics-file"));
  });
});

describe("ops bench helpers", () => {
  it("computes exact plugin precision, recall, and F1", () => {
    const perfect = scorePluginSelection(
      ["ops-github", "ops-vercel"],
      ["ops-github", "ops-vercel"],
    );
    assert.equal(perfect.f1, 1);
    const partial = scorePluginSelection(["ops-github", "ops-vercel"], ["ops-github", "ops-aws"]);
    assert.equal(partial.precision, 0.5);
    assert.equal(partial.recall, 0.5);
    assert.equal(partial.f1, 0.5);
  });

  it("normalizes suffixed and bare hub route names against the plugin corpus", () => {
    const known = new Set(["ops-github", "ops-vercel", "ops-aws"]);
    assert.equal(normalizeExpertToPlugin("ops-github-read", known), "ops-github");
    assert.equal(normalizeExpertToPlugin("ops-github-write", known), "ops-github");
    assert.equal(normalizeExpertToPlugin("github", known), "ops-github");
    const scored = scorePluginSelection(["ops-github", "ops-vercel"], ["github", "vercel"], known);
    assert.equal(scored.f1, 1);
  });

  it("summarizes live JSONL router telemetry records into token savings and top plugins", () => {
    const report = summarizeRouterMetrics(
      [
        {
          ts: "2026-12-20T22:00:00Z",
          source: "http",
          provider: "cascade",
          skillMode: "routed",
          latencyMs: 120,
          activatedExperts: ["github", "vercel"],
          activatedToolCount: 8,
          includeSkillDocs: true,
          requiresWrite: false,
          requiresPrivileged: false,
        },
        {
          ts: "2026-12-20T22:01:00Z",
          source: "mcp",
          provider: "cascade",
          skillMode: "lora-hybrid",
          latencyMs: 40,
          activatedExperts: ["ops-github-write"],
          activatedToolCount: 3,
          includeSkillDocs: false,
          requiresWrite: true,
          requiresPrivileged: false,
        },
      ],
      "/tmp/router-metrics.jsonl",
    );
    assert.equal(report.turns, 2);
    assert.equal(report.bySource.http, 1);
    assert.equal(report.bySource.mcp, 1);
    assert.equal(report.writeTurns, 1);
    assert.equal(report.topPlugins[0]?.plugin, "ops-github");
    assert.equal(report.topPlugins[0]?.count, 2);
    assert.ok(report.meanTokenReductionPct > 80);
    assert.ok(report.estimatedTotalTokensSaved > 50_000);
  });

  it("measures the real tickit plugin corpus without throwing", () => {
    const corpus = measureStaticCorpus();
    assert.ok(corpus.pluginCount >= 10);
    assert.ok(corpus.skillFileCount >= 10);
    assert.ok(corpus.totalSkillChars > 10_000);
  });
});
