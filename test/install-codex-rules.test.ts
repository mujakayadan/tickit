import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import {
  mergeCodexAgentsMd,
  mergeCodexConfigToml,
  mergeTickitMarketplace,
  pruneNonTargetPlugins,
  removeCodexMcpConfig,
  renderCodexMcpBlock,
  stripCodexAgentsMd,
  stripCodexConfigToml,
  syncCodexMcpConfig,
  syncCodexRules,
} from "../scripts/install.ts";

describe("Codex global AGENTS.md sync", () => {
  it("wraps rules in tickit markers when starting from empty content", () => {
    const out = mergeCodexAgentsMd("", "# Rule A\n\nDo X.");
    assert.ok(out.startsWith("<!-- tickit:start -->\n"));
    assert.ok(out.includes("# Rule A\n\nDo X."));
    assert.ok(out.endsWith("<!-- tickit:end -->\n"));
  });

  it("preserves user instructions and replaces only the tickit section on re-sync", () => {
    const initial = "# My personal rules\n\nKeep answers brief.\n";
    const first = mergeCodexAgentsMd(initial, "Rule v1");
    assert.ok(first.includes("# My personal rules"));
    assert.ok(first.includes("Rule v1"));

    const second = mergeCodexAgentsMd(first, "Rule v2");
    assert.ok(second.includes("# My personal rules"));
    assert.ok(second.includes("Rule v2"));
    assert.ok(!second.includes("Rule v1"));
    assert.equal(second.match(/<!-- tickit:start -->/g)?.length, 1);
  });

  it("strips only the tickit block and preserves surrounding user content", () => {
    const withRules = mergeCodexAgentsMd("# My notes\n\nCustom.", "Synced rule");
    const stripped = stripCodexAgentsMd(withRules);
    assert.equal(stripped, "# My notes\n\nCustom.\n");

    const onlyRules = mergeCodexAgentsMd("", "Synced rule");
    assert.equal(stripCodexAgentsMd(onlyRules), "");
  });
});

describe("Codex desktop config.toml MCP sync (RPT-0048 / RPT-0050)", () => {
  it("renders HTTP and stdio MCP tables cleanly and merges/strips without disturbing user config", () => {
    const block = renderCodexMcpBlock({
      "ops-models-read": {
        url: "http://127.0.0.1:47821/mcp/models",
        bearer_token_env_var: "OPS_MCP_TOKEN",
      },
      ops_control_write: {
        command: "node",
        args: ["/opt/tickit/run-mcp.ts", "--tier", "write"],
      },
    });
    assert.ok(block.includes("[mcp_servers.ops_models_read]"));
    assert.ok(block.includes('url = "http://127.0.0.1:47821/mcp/models"'));
    assert.ok(block.includes('bearer_token_env_var = "OPS_MCP_TOKEN"'));
    assert.ok(block.includes("[mcp_servers.ops_control_write]"));
    assert.ok(block.includes('command = "node"'));

    const existing =
      '[mcp_servers.plenum]\ncommand = "node"\n\n[projects."/code/app"]\ntrust_level = "trusted"\n';
    const merged = mergeCodexConfigToml(existing, block);
    assert.ok(merged.includes("[mcp_servers.plenum]"));
    assert.ok(merged.includes('[projects."/code/app"]'));
    assert.ok(merged.includes("# tickit:mcp:start"));
    assert.ok(merged.includes("[mcp_servers.ops_models_read]"));

    const resynced = mergeCodexConfigToml(
      merged,
      '[mcp_servers.ops_control_read]\nurl = "http://127.0.0.1:47821/mcp/control"',
    );
    assert.equal(resynced.match(/# tickit:mcp:start/g)?.length, 1);
    assert.ok(!resynced.includes("[mcp_servers.ops_models_read]"));
    assert.ok(resynced.includes("[mcp_servers.ops_control_read]"));

    assert.equal(stripCodexConfigToml(resynced), existing);
  });

  it("syncs enabled compiled plugins into ~/.codex/config.toml while skipping disabled non-core plugins", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickit-codex-mcp-"));
    try {
      const outDir = join(dir, "compiled");
      const homeDir = join(dir, "home");
      mkdirSync(join(outDir, "ops-control"), { recursive: true });
      mkdirSync(join(outDir, "ops-models"), { recursive: true });
      mkdirSync(join(outDir, "ops-aws"), { recursive: true });
      writeFileSync(
        join(outDir, "ops-control", ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            ops_control_read: {
              type: "http",
              url: "http://127.0.0.1:47821/mcp/control",
              bearer_token_env_var: "OPS_MCP_TOKEN",
            },
          },
        }),
      );
      writeFileSync(
        join(outDir, "ops-models", ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            ops_models_read: {
              type: "http",
              url: "http://127.0.0.1:47821/mcp/models",
              bearer_token_env_var: "OPS_MCP_TOKEN",
            },
          },
        }),
      );
      writeFileSync(
        join(outDir, "ops-aws", ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            ops_aws_read: {
              type: "http",
              url: "http://127.0.0.1:47821/mcp/aws",
              bearer_token_env_var: "OPS_MCP_TOKEN",
            },
          },
        }),
      );

      // Even if ops-control is listed in disabledPlugins, ALWAYS_ON keeps it enabled; ops-aws is skipped.
      const count = syncCodexMcpConfig(outDir, homeDir, ["ops-control", "ops-aws"]);
      assert.equal(count, 2);
      const written = readFileSync(join(homeDir, ".codex", "config.toml"), "utf8");
      assert.ok(written.includes("[mcp_servers.ops_control_read]"));
      assert.ok(written.includes("[mcp_servers.ops_models_read]"));
      assert.ok(!written.includes("[mcp_servers.ops_aws_read]"));

      writeFileSync(join(outDir, "ops-control", "AGENTS.md"), "# Control rule");
      writeFileSync(join(outDir, "ops-aws", "AGENTS.md"), "# AWS rule");
      const ruleCount = syncCodexRules(outDir, homeDir, ["ops-control", "ops-aws"]);
      assert.equal(ruleCount, 1);
      const agentsMd = readFileSync(join(homeDir, ".codex", "AGENTS.md"), "utf8");
      assert.ok(agentsMd.includes("# Control rule"));
      assert.ok(!agentsMd.includes("# AWS rule"));

      assert.equal(removeCodexMcpConfig(homeDir), true);
      assert.equal(readFileSync(join(homeDir, ".codex", "config.toml"), "utf8"), "");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prunes target-restricted plugins (e.g. cursor-only ops-models) and drops stale marketplace entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "tickit-target-prune-"));
    try {
      const pluginsRoot = join(dir, "plugins");
      const codexOut = join(dir, "codex-out");
      const cursorOut = join(dir, "cursor-out");
      mkdirSync(join(pluginsRoot, "ops-models", ".litemcp"), { recursive: true });
      mkdirSync(join(pluginsRoot, "ops-core", ".litemcp"), { recursive: true });
      writeFileSync(
        join(pluginsRoot, "ops-models", ".litemcp", "plugin.json"),
        JSON.stringify({ name: "ops-models", targets: ["cursor"] }),
      );
      writeFileSync(
        join(pluginsRoot, "ops-core", ".litemcp", "plugin.json"),
        JSON.stringify({ name: "ops-core" }),
      );

      for (const out of [codexOut, cursorOut]) {
        mkdirSync(join(out, "ops-models"), { recursive: true });
        mkdirSync(join(out, "ops-core"), { recursive: true });
      }

      assert.deepEqual(pruneNonTargetPlugins("codex", codexOut, pluginsRoot), ["ops-models"]);
      assert.equal(existsSync(join(codexOut, "ops-models")), false);
      assert.equal(existsSync(join(codexOut, "ops-core")), true);

      assert.deepEqual(pruneNonTargetPlugins("cursor", cursorOut, pluginsRoot), []);
      assert.equal(existsSync(join(cursorOut, "ops-models")), true);

      const merged = mergeTickitMarketplace(
        {
          name: "tickit",
          plugins: [
            { name: "ops-models", source: { source: "local", path: "./.codex/tickit/ops-models" } },
            { name: "custom-plugin", source: { source: "local", path: "./custom" } },
          ],
        },
        ["ops-core"],
        dir,
        join(dir, ".codex", "tickit"),
      );
      const names = merged.plugins.map((p) => String(p.name));
      assert.ok(names.includes("ops-core"));
      assert.ok(names.includes("custom-plugin"));
      assert.ok(!names.includes("ops-models"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
