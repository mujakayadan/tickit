import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  CONTROL_MARKER,
  controlGapHooks,
  detectResponseGap,
} from "../plugins/ops-control/gap-report.ts";
import githubProvider from "../plugins/ops-github/provider.ts";

let tempHome = "";
let prevOpsHome: string | undefined;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "ops-gap-report-"));
  prevOpsHome = process.env.OPS_HOME;
  process.env.OPS_HOME = tempHome;
});

afterEach(() => {
  if (prevOpsHome === undefined) delete process.env.OPS_HOME;
  else process.env.OPS_HOME = prevOpsHome;
  rmSync(tempHome, { recursive: true, force: true });
});

describe("ops-control gap-report stop hook", () => {
  it("detects explicit missing-tool phrases in assistant responses", () => {
    assert.ok(
      detectResponseGap(
        "Tag GitHub Release v2.0.1: ops-github_write has no github_release_create tool (only github_release_list).",
      ),
    );
    assert.ok(detectResponseGap("DigitalOcean has no MCP destroy tool."));
    assert.equal(detectResponseGap("All checks passed and PR #265 is merged."), null);
  });

  it("stays silent on normal turns without tool errors or gap phrases", async () => {
    const hooks = controlGapHooks(() => 1_700_000_000_000);
    await hooks.beforePrompt?.({
      harness: "antigravity",
      event: "beforePrompt",
      conversationId: "conv-clean",
      prompt: "Check PR status",
    });
    const res = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-clean",
      output: "PR #10 checks are green.",
    });
    assert.deepEqual(res, {});
  });

  it("prompts once when response mentions a missing ops-* tool and stays silent after control_report", async () => {
    const hooks = controlGapHooks(() => 1_700_000_000_000);
    await hooks.beforePrompt?.({
      harness: "antigravity",
      event: "beforePrompt",
      conversationId: "conv-gap",
      prompt: "Create release v2.0.1",
    });

    const first = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-gap",
      output: "ops-github_write has no github_release_create tool. Create it in GitHub UI.",
    });
    assert.ok(first?.followupMessage?.startsWith(CONTROL_MARKER));

    // Second stop in same turn does not loop.
    const second = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-gap",
      output: "Filed report.",
    });
    assert.deepEqual(second, {});
  });

  it("does not prompt when control_report was already called in the same turn", async () => {
    const hooks = controlGapHooks(() => 1_700_000_000_000);
    await hooks.beforePrompt?.({
      harness: "antigravity",
      event: "beforePrompt",
      conversationId: "conv-reported",
      prompt: "Run ops tool",
    });
    await hooks.afterMcp?.({
      harness: "antigravity",
      event: "afterMcp",
      conversationId: "conv-reported",
      mcpServer: "ops-github_write",
      mcpTool: "github_release_create",
      error: "Unexpected CLI error",
    });
    await hooks.afterMcp?.({
      harness: "antigravity",
      event: "afterMcp",
      conversationId: "conv-reported",
      mcpServer: "ops-control_read",
      mcpTool: "control_report",
    });

    const res = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-reported",
      output: "ops-github_write has no github_release_create tool.",
    });
    assert.deepEqual(res, {});
  });
});

describe("ops-github release tools", () => {
  it("exposes github_release_create (write), github_release_edit (write), and github_release_delete (privileged)", () => {
    const create = githubProvider.tools.find((t) => t.name === "github_release_create");
    const edit = githubProvider.tools.find((t) => t.name === "github_release_edit");
    const del = githubProvider.tools.find((t) => t.name === "github_release_delete");
    assert.equal(create?.tier, "write");
    assert.equal(edit?.tier, "write");
    assert.equal(del?.tier, "privileged");
    assert.equal(
      del?.confirm?.({ repo: "acme/app", tag: "v2.0.1", cleanupTag: false } as never),
      "acme/app:v2.0.1",
    );
  });
});
