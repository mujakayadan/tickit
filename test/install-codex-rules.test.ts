import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { mergeCodexAgentsMd, stripCodexAgentsMd } from "../scripts/install.ts";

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
