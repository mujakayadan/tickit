import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { GITHUB_WATCH_MARKER, githubCiWatchHooks } from "../plugins/ops-github/ci-watch.ts";
import { runWaitCommand } from "../scripts/wait.ts";

let tempHome = "";
let prevOpsHome: string | undefined;

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "ops-ci-watch-"));
  prevOpsHome = process.env.OPS_HOME;
  process.env.OPS_HOME = tempHome;
});

afterEach(() => {
  if (prevOpsHome === undefined) delete process.env.OPS_HOME;
  else process.env.OPS_HOME = prevOpsHome;
  rmSync(tempHome, { recursive: true, force: true });
});

describe("ops-github CI-watch stop hook", () => {
  it("stays silent on turns without PR create/merge/rerun", async () => {
    const hooks = githubCiWatchHooks(() => 1_700_000_000_000);
    await hooks.beforePrompt?.({
      harness: "antigravity",
      event: "beforePrompt",
      conversationId: "conv-idle",
      prompt: "Check git status",
    });
    const res = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-idle",
    });
    assert.deepEqual(res, {});
  });

  it("prompts once when github_pr_create is called without launching ops github pr-wait", async () => {
    const hooks = githubCiWatchHooks(() => 1_700_000_000_000);
    await hooks.beforePrompt?.({
      harness: "antigravity",
      event: "beforePrompt",
      conversationId: "conv-pr",
      prompt: "Open PR",
    });
    await hooks.afterMcp?.({
      harness: "antigravity",
      event: "afterMcp",
      conversationId: "conv-pr",
      mcpServer: "ops-github_write",
      mcpTool: "github_pr_create",
      toolInput: { repo: "acme/app" },
      resultJson: JSON.stringify({
        url: "https://github.com/acme/app/pull/8",
        repo: "acme/app",
        number: 8,
        watchCommand: "ops github pr-wait acme/app#8",
      }),
    });

    const first = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-pr",
    });
    assert.ok(first?.followupMessage?.startsWith(GITHUB_WATCH_MARKER));
    assert.ok(first?.followupMessage?.includes("ops github pr-wait acme/app#8"));

    // Second stop does not loop.
    const second = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-pr",
    });
    assert.deepEqual(second, {});
  });

  it("stays silent once ops github pr-wait is launched after github_pr_create", async () => {
    const hooks = githubCiWatchHooks(() => 1_700_000_000_000);
    await hooks.beforePrompt?.({
      harness: "antigravity",
      event: "beforePrompt",
      conversationId: "conv-watched",
      prompt: "Open PR and watch CI",
    });
    await hooks.afterMcp?.({
      harness: "antigravity",
      event: "afterMcp",
      conversationId: "conv-watched",
      mcpServer: "ops-github_write",
      mcpTool: "github_pr_create",
      toolInput: { repo: "acme/app" },
      resultJson: JSON.stringify({
        url: "https://github.com/acme/app/pull/9",
        repo: "acme/app",
        number: 9,
        watchCommand: "ops github pr-wait acme/app#9",
      }),
    });
    await hooks.afterShell?.({
      harness: "antigravity",
      event: "afterShell",
      conversationId: "conv-watched",
      command: "ops github pr-wait acme/app#9",
    });

    const res = await hooks.stop?.({
      harness: "antigravity",
      event: "stop",
      conversationId: "conv-watched",
    });
    assert.deepEqual(res, {});
  });

  it("accepts --repo and --pr flags in ops github pr-wait", async () => {
    const code = await runWaitCommand(["pr-wait", "--repo", "acme/app", "--pr", "8"], {
      fetchPrChecks: async (repo, number) => {
        assert.equal(repo, "acme/app");
        assert.equal(number, 8);
        return [{ name: "ci", state: "SUCCESS", bucket: "pass" }];
      },
      stdout: () => {},
      stderr: () => {},
      token: "",
    });
    assert.equal(code, 0);
  });
});
