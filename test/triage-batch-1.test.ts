import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import doProvider from "../plugins/ops-digitalocean/provider.ts";
import { sliceTailLog } from "../plugins/ops-github/provider.ts";
import { runWaitCommand, waitForPrChecks } from "../scripts/wait.ts";
import { detectBaseRef, resolveWorktreeRepo } from "../scripts/worktree.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("github_run_failed_logs tail slicing (RPT-0005 / RPT-0015)", () => {
  it("preserves the tail lines and char cap with an omission header", () => {
    const lines = Array.from({ length: 500 }, (_, i) => `line-${i + 1}`);
    const out = sliceTailLog(lines.join("\n"), 10, 45_000);
    assert.ok(out.includes("omitted 490 leading lines"));
    assert.ok(out.includes("line-500"));
    assert.ok(!out.includes("line-1\n"));

    const charCapped = sliceTailLog(`${"a".repeat(2000)}FINAL_ERROR`, 400, 50);
    assert.ok(charCapped.includes("FINAL_ERROR"));
    assert.ok(charCapped.includes("leading chars"));
  });
});

describe("ops worktree repo & base detection (RPT-0008)", () => {
  it("resolves the git repo at CWD and falls back to local main without origin", () => {
    const savedGitEnv: Record<string, string | undefined> = {};
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) {
      savedGitEnv[key] = process.env[key];
      delete process.env[key];
    }
    try {
      const repo = mkdtempSync(join(tmpdir(), "ops-wt-repo-"));
      tempDirs.push(repo);
      execFileSync("git", ["init", "-b", "main"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["config", "user.email", "ci@example.com"], {
        cwd: repo,
        windowsHide: true,
      });
      execFileSync("git", ["config", "user.name", "CI"], { cwd: repo, windowsHide: true });
      writeFileSync(join(repo, "README.md"), "# demo\n");
      execFileSync("git", ["add", "README.md"], { cwd: repo, windowsHide: true });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repo, windowsHide: true });

      assert.equal(
        realpathSync.native(resolveWorktreeRepo(undefined, repo)).toLowerCase(),
        realpathSync.native(repo).toLowerCase(),
      );
      assert.equal(detectBaseRef(repo), "main");
      assert.equal(detectBaseRef(repo, "custom-ref"), "custom-ref");
    } finally {
      for (const [key, val] of Object.entries(savedGitEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });
});

describe("ops wait run & settle support (RPT-0019)", () => {
  it("polls run-specific jobs via fetchRunChecks after optional settle delay", async () => {
    let sleptMs = 0;
    let calls = 0;
    const stdout: string[] = [];
    const { exitCode, summary } = await waitForPrChecks(
      {
        repo: "acme/app",
        number: 42,
        runId: "99999",
        settleSec: 5,
        intervalSec: 1,
        timeoutSec: 30,
      },
      {
        sleepMs: async (ms) => {
          sleptMs += ms;
        },
        fetchRunChecks: async (_repo, id) => {
          assert.equal(id, "99999");
          calls += 1;
          return calls === 1
            ? [{ name: "verify", state: "IN_PROGRESS", bucket: "pending" }]
            : [{ name: "verify", state: "SUCCESS", bucket: "pass" }];
        },
        stdout: (line) => stdout.push(line),
        stderr: () => {},
        token: "",
      },
    );
    assert.equal(exitCode, 0);
    assert.equal(summary.status, "pass");
    assert.ok(sleptMs >= 5000);
    assert.equal(calls, 2);
  });

  it("dispatches ops wait run <repo> <runId>", async () => {
    const code = await runWaitCommand(["run", "acme/app", "123456"], {
      fetchRunChecks: async (_repo, id) => {
        assert.equal(id, "123456");
        return [{ name: "ci", state: "SUCCESS", bucket: "pass" }];
      },
      stdout: () => {},
      stderr: () => {},
      token: "",
    });
    assert.equal(code, 0);
  });
});

describe("digitalocean_app_logs deploymentId parameter (RPT-0004)", () => {
  it("exposes optional deploymentId on digitalocean_app_logs input schema", () => {
    const tool = doProvider.tools.find((t) => t.name === "digitalocean_app_logs");
    assert.ok(tool);
    const props = (tool.input as { properties?: Record<string, unknown> }).properties ?? {};
    assert.ok("deploymentId" in props);
  });
});
