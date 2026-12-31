import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "vitest";
import { deepMerge, loadConfig } from "../packages/core/config.ts";
import { callTool, render, toolsForTier } from "../packages/core/mcp-server.ts";
import type { Cli, ToolContext } from "../packages/core/types.ts";
import github, {
  boundApiGetResponse,
  buildDiscussionSearchQuery,
  buildWorkflowDispatchArgs,
  classifyStatusRollup,
  ensurePromotePr,
  filterAndFormatRepos,
  hasPromotionBranches,
  inspectBranchPolicyBlock,
  mergeMethodFor,
  parseBitwardenFieldSelector,
  provisionSecretFromBitwarden,
  repoArchiveConfirmFor,
  repoRenameConfirmFor,
  repoSecretConfirmFor,
  resetGraphqlMutationState,
  resolveDiscussionCategory,
  sliceFailedRunLogs,
  validateApiGetPath,
} from "../plugins/ops-github/provider.ts";

function findTool(name: string) {
  const found = github.tools.find((t) => t.name === name);
  assert.ok(found, `missing tool ${name}`);
  return found;
}

describe("github_repo_archive", () => {
  it("builds typed archive and unarchive confirmations", () => {
    assert.equal(repoArchiveConfirmFor("acme/app", true), "archive acme/app");
    assert.equal(repoArchiveConfirmFor("acme/app", false), "unarchive acme/app");
  });

  it("archives and unarchives via argument arrays only after typed confirmation", async () => {
    const tool = findTool("github_repo_archive");
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      return "✓ Archived repository acme/app\n";
    }) as unknown as Cli;

    await assert.rejects(
      async () =>
        tool.run({ repo: "acme/app", archived: true, confirm: "wrong" }, {
          cli,
        } as unknown as ToolContext),
      /Confirmation mismatch.*archive acme\/app/,
    );
    assert.equal(calls.length, 0);

    await assert.rejects(
      async () =>
        tool.run({ repo: "acme/app", archived: false, confirm: "archive acme/app" }, {
          cli,
        } as unknown as ToolContext),
      /Confirmation mismatch.*unarchive acme\/app/,
    );
    assert.equal(calls.length, 0);

    const archived = await tool.run(
      { repo: "acme/app", archived: true, confirm: "archive acme/app" },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(archived, {
      repo: "acme/app",
      archived: true,
      output: "✓ Archived repository acme/app",
    });
    assert.deepEqual(calls[0], ["repo", "archive", "acme/app", "--yes"]);

    calls.length = 0;
    const unarchived = await tool.run(
      { repo: "acme/app", archived: false, confirm: "unarchive acme/app" },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(unarchived, {
      repo: "acme/app",
      archived: false,
      output: "✓ Archived repository acme/app",
    });
    assert.deepEqual(calls[0], ["repo", "unarchive", "acme/app", "--yes"]);
  });

  it("enforces owner scope inside callTool", async () => {
    const cfg = deepMerge(loadConfig(), {
      providers: { github: { scope: { owners: ["acme"] } } },
    });
    const tools = toolsForTier(github, "write", cfg);
    await assert.rejects(
      () =>
        callTool(
          github,
          tools,
          "github_repo_archive",
          { repo: "other/app", confirm: "archive other/app" },
          cfg,
        ),
      /Scope policy: owner "other" is not in/,
    );
  });
});

describe("github_pr_merge single-branch main support", () => {
  it("detects promotion branches and fails closed on non-404 errors", async () => {
    const devCalls: string[][] = [];
    const withDev = (async (args: string[]) => {
      devCalls.push(args);
      if (args[1] === "repos/acme/app/branches/dev") return { name: "dev" };
      throw new Error("gh: Not Found (HTTP 404)");
    }) as unknown as Cli;
    assert.equal(await hasPromotionBranches(withDev, "acme/app"), true);
    assert.equal(devCalls.length, 1);

    const withStaging = (async (args: string[]) => {
      if (args[1] === "repos/acme/app/branches/staging") return { name: "staging" };
      throw new Error("gh: Not Found (HTTP 404)");
    }) as unknown as Cli;
    assert.equal(await hasPromotionBranches(withStaging, "acme/app"), true);

    const singleBranch = (async () => {
      throw new Error("gh: Not Found (HTTP 404)");
    }) as unknown as Cli;
    assert.equal(await hasPromotionBranches(singleBranch, "acme/app"), false);

    const apiFailure = (async () => {
      throw new Error("gh: Internal Server Error (HTTP 500)");
    }) as unknown as Cli;
    await assert.rejects(() => hasPromotionBranches(apiFailure, "acme/app"), /HTTP 500/);
  });

  it("allows squash into main in mergeMethodFor only when no promotion branches exist", () => {
    assert.throws(
      () => mergeMethodFor("main", "alice/feat/login", "auto", { hasPromotionBranches: true }),
      /must target dev/,
    );
    assert.equal(
      mergeMethodFor("main", "alice/feat/login", "auto", { hasPromotionBranches: false }),
      "squash",
    );
    assert.equal(
      mergeMethodFor("main", "alice/feat/login", "squash", { hasPromotionBranches: false }),
      "squash",
    );
    assert.equal(
      mergeMethodFor("main", "alice/feat/login", "merge", { hasPromotionBranches: false }),
      "merge",
    );
  });

  it("blocks feature->main when dev exists and allows typed-confirmed squash on single-branch repos", async () => {
    const tool = findTool("github_pr_merge");
    let repoHasDev = true;
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "main",
          headRefName: "alice/feat/solo",
          headRefOid: "abc1234",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
        };
      }
      if (args[0] === "api" && args[1]?.startsWith("repos/acme/solo/branches/")) {
        if (repoHasDev && args[1].endsWith("/dev")) return { name: "dev" };
        throw new Error("gh: Not Found (HTTP 404)");
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return JSON.stringify([{ name: "ci", bucket: "pass" }]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged pull request #42";
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    // With dev present, guardrail stays intact even if confirm is passed.
    await assert.rejects(
      async () =>
        tool.run(
          {
            repo: "acme/solo",
            number: 42,
            method: "auto",
            deleteBranch: true,
            confirm: "acme/solo#42",
          },
          { cli } as unknown as ToolContext,
        ),
      /must target dev/,
    );

    // Without dev/qa/staging, missing confirmation fails cleanly with the required token.
    repoHasDev = false;
    calls.length = 0;
    await assert.rejects(
      async () =>
        tool.run({ repo: "acme/solo", number: 42, method: "auto", deleteBranch: true }, {
          cli,
        } as unknown as ToolContext),
      /Confirmation mismatch.*acme\/solo#42/,
    );
    assert.equal(
      calls.some((c) => c[0] === "pr" && c[1] === "merge"),
      false,
    );

    // With exact typed confirmation, squash-merges into main without ensurePromotePr.
    calls.length = 0;
    const merged = await tool.run(
      {
        repo: "acme/solo",
        number: 42,
        method: "auto",
        deleteBranch: true,
        confirm: "acme/solo#42",
      },
      { cli } as unknown as ToolContext,
    );
    assert.equal(merged, "Merged pull request #42");
    const mergeCall = calls.find((c) => c[0] === "pr" && c[1] === "merge");
    assert.deepEqual(mergeCall, [
      "pr",
      "merge",
      "42",
      "-R",
      "acme/solo",
      "--squash",
      "--match-head-commit",
      "abc1234",
      "--delete-branch",
    ]);
  });

  it("applies the same single-branch main rule and typed confirmation to github_pr_auto_merge", async () => {
    const tool = findTool("github_pr_auto_merge");
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "main",
          headRefName: "alice/feat/solo",
          headRefOid: "def5678",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
        };
      }
      if (args[0] === "api" && args[1]?.startsWith("repos/acme/solo/branches/")) {
        throw new Error("gh: Not Found (HTTP 404)");
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Auto-merge enabled";
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    await assert.rejects(
      async () =>
        tool.run(
          { repo: "acme/solo", number: 7, method: "auto", deleteBranch: true, disable: false },
          { cli } as unknown as ToolContext,
        ),
      /Confirmation mismatch.*acme\/solo#7/,
    );

    const enabled = await tool.run(
      {
        repo: "acme/solo",
        number: 7,
        method: "auto",
        deleteBranch: true,
        disable: false,
        confirm: "acme/solo#7",
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(enabled, {
      enabled: true,
      repo: "acme/solo",
      number: 7,
      method: "squash",
      output: "Auto-merge enabled",
    });
    assert.ok(calls.some((c) => c.includes("--auto") && c.includes("--squash")));
  });
});

describe("github_workflow_dispatch", () => {
  it("validates workflow, ref, and bounded inputs and emits -f argument arrays", () => {
    const built = buildWorkflowDispatchArgs({
      repo: "acme/app",
      workflow: "deploy.yml",
      ref: "main",
      inputs: { env: "staging", target: "@literal-value" },
    });
    assert.deepEqual(built, {
      args: [
        "workflow",
        "run",
        "deploy.yml",
        "--repo",
        "acme/app",
        "--ref",
        "main",
        "-f",
        "env=staging",
        "-f",
        "target=@literal-value",
      ],
      inputKeys: ["env", "target"],
    });

    assert.throws(
      () => buildWorkflowDispatchArgs({ repo: "acme/app", workflow: "--help" }),
      /must not start with/,
    );
    assert.throws(
      () => buildWorkflowDispatchArgs({ repo: "acme/app", workflow: "ci..yml" }),
      /must not contain/,
    );
    assert.throws(
      () =>
        buildWorkflowDispatchArgs({ repo: "acme/app", workflow: "ci.yml", ref: "refs/heads/main" }),
      /Invalid branch name/,
    );
    assert.throws(
      () =>
        buildWorkflowDispatchArgs({
          repo: "acme/app",
          workflow: "ci.yml",
          inputs: { "-bad": "1" },
        }),
      /Invalid workflow input key/,
    );
    assert.throws(
      () =>
        buildWorkflowDispatchArgs({
          repo: "acme/app",
          workflow: "ci.yml",
          inputs: { note: "x".repeat(2001) },
        }),
      /exceeds 2000 characters/,
    );
    const tooMany = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`k${i}`, "v"]));
    assert.throws(
      () => buildWorkflowDispatchArgs({ repo: "acme/app", workflow: "ci.yml", inputs: tooMany }),
      /at most 25 inputs/,
    );
  });

  it("dispatches a workflow run and surfaces watchCommand when gh returns a run URL", async () => {
    const tool = findTool("github_workflow_dispatch");
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      return "✓ Created workflow_dispatch event for deploy.yml at main\nhttps://github.com/acme/app/actions/runs/555666777\n";
    }) as unknown as Cli;

    const result = await tool.run(
      {
        repo: "acme/app",
        workflow: "deploy.yml",
        ref: "main",
        inputs: { environment: "staging" },
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(calls[0], [
      "workflow",
      "run",
      "deploy.yml",
      "--repo",
      "acme/app",
      "--ref",
      "main",
      "-f",
      "environment=staging",
    ]);
    assert.deepEqual(result, {
      repo: "acme/app",
      workflow: "deploy.yml",
      ref: "main",
      inputKeys: ["environment"],
      output:
        "✓ Created workflow_dispatch event for deploy.yml at main\nhttps://github.com/acme/app/actions/runs/555666777",
      runId: "555666777",
      watchCommand: "ops wait run acme/app 555666777 --settle 5",
    });
  });
});

describe("github_run_failed_logs jobId and multi-job tail split", () => {
  it("splits tail line and char budgets across multiple failed jobs without drowning short jobs", () => {
    const jobA = [
      "lint (ubuntu-latest)\tRun biome\t2026-01-01T00:00:01Z src/app.ts:12 lint/style error",
      "lint (ubuntu-latest)\tRun biome\t2026-01-01T00:00:02Z LINT_ROOT_CAUSE_ERR",
    ];
    const jobB = Array.from(
      { length: 600 },
      (_, i) =>
        `test (windows-latest)\tRun vitest\t2026-01-01T00:00:03Z verbose-noise-${i} ${"x".repeat(40)}`,
    );
    jobB.push("test (windows-latest)\tRun vitest\t2026-01-01T00:00:04Z WINDOWS_FINAL_FAILURE");

    const out = sliceFailedRunLogs([...jobA, ...jobB].join("\n"), 40, 2000);
    assert.ok(out.length <= 2000, `expected <= 2000 chars, got ${out.length}`);
    assert.ok(out.includes("=== Failed job 1/2: lint (ubuntu-latest) (2 lines) ==="));
    assert.ok(out.includes("LINT_ROOT_CAUSE_ERR"));
    assert.ok(out.includes("=== Failed job 2/2: test (windows-latest) (601 lines) ==="));
    assert.ok(out.includes("WINDOWS_FINAL_FAILURE"));
  });

  it("passes --job when jobId is provided and falls back to runId otherwise", async () => {
    const tool = findTool("github_run_failed_logs");
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      return "build\tTest\t2026-01-01T00:00:01Z FAIL src/x.test.ts\n";
    }) as unknown as Cli;

    await tool.run({ repo: "acme/app", jobId: "987654321", tailLines: 200, maxChars: 10000 }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(calls[0], [
      "run",
      "view",
      "--job",
      "987654321",
      "-R",
      "acme/app",
      "--log-failed",
    ]);

    calls.length = 0;
    await tool.run({ repo: "acme/app", runId: "123456", tailLines: 200, maxChars: 10000 }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(calls[0], ["run", "view", "123456", "-R", "acme/app", "--log-failed"]);

    await assert.rejects(
      async () =>
        tool.run({ repo: "acme/app", tailLines: 200, maxChars: 10000 }, {
          cli,
        } as unknown as ToolContext),
      /runId or jobId/,
    );
  });

  it("falls back to actions/jobs/<jobId>/logs when workflow run is still in_progress (or annotations on 404/empty)", async () => {
    const tool = findTool("github_run_failed_logs");
    const calls: string[][] = [];
    let jobApiMode: "logs" | "404" | "empty" | "500" = "logs";

    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "run" && args[1] === "view") {
        throw new Error(
          "gh exited with code 1: run 52336478672 is still in progress; logs will be available when it is complete",
        );
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/actions/jobs/987654321/logs") {
        if (jobApiMode === "logs") {
          const prefix = Array.from({ length: 10 }, (_, i) => `2026-01-01T00:00:0${i}Z step-${i}`);
          return [...prefix, "2026-01-01T00:00:10Z FAIL test/review.test.ts > windows-latest"].join(
            "\n",
          );
        }
        if (jobApiMode === "empty") return "  \n";
        if (jobApiMode === "404") throw new Error("gh: Not Found (HTTP 404)");
        throw new Error("gh: Internal Server Error (HTTP 500)");
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/actions/jobs/987654321") {
        return {
          run_id: 52336478672,
          check_run_url: "https://api.github.com/repos/acme/app/check-runs/987654321",
        };
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/actions/runs/52336478672") {
        return {
          id: 52336478672,
          name: "CI",
          status: "in_progress",
          conclusion: null,
          html_url: "https://github.com/acme/app/actions/runs/52336478672",
          check_suite_id: 777888,
        };
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/check-suites/777888/check-runs") {
        return {
          total_count: 2,
          check_runs: [
            {
              id: 987654321,
              name: "verify (windows-latest)",
              status: "completed",
              conclusion: "failure",
              output: { annotations_count: 1 },
            },
            {
              id: 987654322,
              name: "verify (ubuntu-latest)",
              status: "in_progress",
              conclusion: null,
              output: { annotations_count: 0 },
            },
          ],
        };
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/check-runs/987654321/annotations") {
        return [
          {
            path: "test/review.test.ts",
            start_line: 548,
            annotation_level: "failure",
            message: "Process completed with exit code 1.",
          },
        ];
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const tailed = (await tool.run(
      { repo: "acme/app", runId: "52336478672", jobId: "987654321", tailLines: 3, maxChars: 2000 },
      { cli } as unknown as ToolContext,
    )) as string;
    assert.deepEqual(calls, [
      ["run", "view", "--job", "987654321", "-R", "acme/app", "--log-failed"],
      ["api", "repos/acme/app/actions/jobs/987654321/logs"],
    ]);
    assert.match(tailed, /omitted 8 leading lines/);
    assert.match(tailed, /FAIL test\/review\.test\.ts > windows-latest/);

    jobApiMode = "404";
    calls.length = 0;
    const from404 = (await tool.run(
      { repo: "acme/app", jobId: "987654321", tailLines: 50, maxChars: 2000 },
      { cli } as unknown as ToolContext,
    )) as string;
    assert.match(from404, /Check run: verify \(windows-latest\)/);
    assert.match(from404, /Process completed with exit code 1/);

    jobApiMode = "empty";
    calls.length = 0;
    const fromEmpty = (await tool.run(
      { repo: "acme/app", runId: "52336478672", jobId: "987654321", tailLines: 50, maxChars: 2000 },
      { cli } as unknown as ToolContext,
    )) as string;
    assert.match(fromEmpty, /Process completed with exit code 1/);

    jobApiMode = "500";
    await assert.rejects(
      async () =>
        tool.run({ repo: "acme/app", jobId: "987654321", tailLines: 50, maxChars: 2000 }, {
          cli,
        } as unknown as ToolContext),
      /HTTP 500/,
    );
  });
});

describe("github_repo_list", () => {
  it("filters case-insensitively by query and compacts 200 repos under maxOutputChars", () => {
    const sample = Array.from({ length: 200 }, (_, i) => ({
      nameWithOwner: `acme/service-${i}`,
      isPrivate: i % 2 === 0,
      isArchived: i === 5,
      description: i === 42 ? "Canonical Tickit CLI" : `Service repository #${i}`,
      primaryLanguage: { name: "TypeScript" },
      defaultBranchRef: { name: "main" },
      updatedAt: "2026-04-01T12:00:00Z",
      url: `https://github.com/acme/service-${i}`,
    }));

    const all = filterAndFormatRepos(sample, undefined, 200);
    assert.equal(all.length, 200);
    assert.ok(JSON.stringify(all, null, 2).length < 60_000);
    assert.equal(all[0]?.primaryLanguage, "TypeScript");
    assert.equal(all[0]?.defaultBranch, "main");

    const matched = filterAndFormatRepos(sample, "tickit", 50);
    assert.equal(matched.length, 1);
    assert.equal(matched[0]?.nameWithOwner, "acme/service-42");
  });

  it("builds gh repo list flags and enforces owner scope", async () => {
    const tool = findTool("github_repo_list");
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      return [
        {
          nameWithOwner: "acme/alpha",
          isPrivate: true,
          isArchived: false,
          description: "Alpha service",
          primaryLanguage: { name: "Go" },
          defaultBranchRef: { name: "main" },
          updatedAt: "2026-04-01T00:00:00Z",
          url: "https://github.com/acme/alpha",
        },
        {
          nameWithOwner: "acme/beta",
          isPrivate: true,
          isArchived: false,
          description: "Beta service",
          primaryLanguage: { name: "Rust" },
          defaultBranchRef: { name: "main" },
          updatedAt: "2026-04-01T00:00:00Z",
          url: "https://github.com/acme/beta",
        },
      ];
    }) as unknown as Cli;

    const out = await tool.run(
      { owner: "acme", visibility: "private", archived: false, query: "beta", limit: 10 },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(calls[0], [
      "repo",
      "list",
      "acme",
      "--limit",
      "200",
      "--visibility",
      "private",
      "--no-archived",
      "--json",
      "nameWithOwner,isPrivate,isArchived,description,primaryLanguage,defaultBranchRef,updatedAt,url",
    ]);
    assert.deepEqual(out, [
      {
        nameWithOwner: "acme/beta",
        isPrivate: true,
        isArchived: false,
        description: "Beta service",
        primaryLanguage: "Rust",
        defaultBranch: "main",
        updatedAt: "2026-04-01T00:00:00Z",
        url: "https://github.com/acme/beta",
      },
    ]);

    const cfg = deepMerge(loadConfig(), {
      providers: { github: { scope: { owners: ["acme"] } } },
    });
    const tools = toolsForTier(github, "read", cfg);
    await assert.rejects(
      () => callTool(github, tools, "github_repo_list", {}, cfg),
      /Scope policy: owner is required/,
    );
    await assert.rejects(
      () => callTool(github, tools, "github_repo_list", { owner: "other" }, cfg),
      /Scope policy: owner "other" is not in/,
    );
  });
});

describe("github_pr_close", () => {
  it("closes a PR with optional comment and protects environment branches on deleteBranch", async () => {
    const tool = findTool("github_pr_close");
    const calls: string[][] = [];
    let headRefName = "alice/feat/old";
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") return { headRefName };
      if (args[0] === "pr" && args[1] === "close") return "✓ Closed pull request acme/app#12\n";
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const simple = await tool.run(
      { repo: "acme/app", number: 12, comment: "- Superseded by #15", deleteBranch: false },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(simple, {
      repo: "acme/app",
      number: 12,
      closed: true,
      deleteBranch: false,
      output: "✓ Closed pull request acme/app#12",
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0], [
      "pr",
      "close",
      "12",
      "--repo",
      "acme/app",
      "--comment=- Superseded by #15",
    ]);

    calls.length = 0;
    const withDelete = await tool.run({ repo: "acme/app", number: 12, deleteBranch: true }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(withDelete, {
      repo: "acme/app",
      number: 12,
      closed: true,
      deleteBranch: true,
      output: "✓ Closed pull request acme/app#12",
    });
    assert.deepEqual(calls[1], ["pr", "close", "12", "--repo", "acme/app", "--delete-branch"]);

    calls.length = 0;
    headRefName = "dev";
    await assert.rejects(
      async () =>
        tool.run({ repo: "acme/app", number: 12, deleteBranch: true }, {
          cli,
        } as unknown as ToolContext),
      /protected environment branch "dev"/,
    );
    assert.equal(
      calls.some((c) => c[0] === "pr" && c[1] === "close"),
      false,
    );
  });
});

describe("github_branch_create", () => {
  it("creates a missing dev branch from main with CRLF-terminated gh output or direct 40-char SHA, and is idempotent", async () => {
    const tool = findTool("github_branch_create");
    const calls: Array<{ args: string[]; input?: string | undefined }> = [];
    let devExists = false;
    const mainSha = "a".repeat(40);
    const directSha = "9a1d1668499c47d890ce10f9f37a65e763f97e8c";
    const cli = (async (args: string[], opts?: { input?: string }) => {
      calls.push({ args, input: opts?.input });
      const joined = args.join(" ");
      if (joined.includes("git/ref/heads/dev")) {
        if (!devExists) throw new Error("gh exited with code 1: 404 Not Found");
        return `${mainSha}\r\n`;
      }
      if (
        joined.includes("git/ref/heads/alice/feat/ direct") ||
        joined.includes("git/ref/heads/alice/feat/sub")
      ) {
        throw new Error("gh exited with code 1: 404 Not Found");
      }
      if (joined.includes("git/ref/heads/main")) return `${mainSha}\r\n`;
      if (joined.includes("git/refs")) {
        const payload = JSON.parse(opts?.input ?? "{}") as { ref: string; sha: string };
        assert.match(payload.sha, /^[0-9a-f]{40}$/);
        if (payload.ref === "refs/heads/dev") devExists = true;
        return { ref: payload.ref, object: { sha: payload.sha } };
      }
      throw new Error(`Unexpected gh args: ${joined}`);
    }) as unknown as Cli;

    const created = await tool.run({ repo: "acme/app", branch: "dev", from: "main" }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(created, {
      created: true,
      alreadyExists: false,
      repo: "acme/app",
      branch: "dev",
      from: "main",
      sha: mainSha,
    });
    const postCall = calls.find((c) => c.args.some((a) => a.includes("git/refs")));
    assert.deepEqual(JSON.parse(postCall?.input ?? "{}"), {
      ref: "refs/heads/dev",
      sha: mainSha,
    });

    // Idempotent when branch already exists (trims trailing CRLF from existingSha)
    const existing = await tool.run({ repo: "acme/app", branch: "dev", from: "main" }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(existing, {
      created: false,
      alreadyExists: true,
      repo: "acme/app",
      branch: "dev",
      from: "main",
      sha: mainSha,
    });

    // Direct 40-char SHA (including uppercase hex) passes straight to POST git/refs as 40-char lowercase hex
    calls.length = 0;
    const fromSha = await tool.run(
      { repo: "acme/app", branch: "alice/feat/sub", from: directSha.toUpperCase() },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(fromSha, {
      created: true,
      alreadyExists: false,
      repo: "acme/app",
      branch: "alice/feat/sub",
      from: directSha.toUpperCase(),
      sha: directSha,
    });
    assert.equal(
      calls.some((c) => c.args.some((a) => a.includes("git/commits/"))),
      false,
    );
    const shaPostCall = calls.find((c) => c.args.some((a) => a.includes("git/refs")));
    assert.deepEqual(JSON.parse(shaPostCall?.input ?? "{}"), {
      ref: "refs/heads/alice/feat/sub",
      sha: directSha,
    });

    // Rejects invalid branch names
    await assert.rejects(
      async () =>
        tool.run({ repo: "acme/app", branch: "dev..bad", from: "main" }, {
          cli,
        } as unknown as ToolContext),
      /Invalid branch name/,
    );
  });
});

describe("github_run_failed_logs pre-start annotations fallback", () => {
  it("falls back to workflow run check-suite check-runs and annotations on log not found or empty logs", async () => {
    const tool = findTool("github_run_failed_logs");
    const calls: string[][] = [];
    let mode: "log-not-found" | "empty" = "log-not-found";

    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "run" && args[1] === "view") {
        if (mode === "log-not-found") {
          throw new Error("gh exited with code 1: log not found: 161868476354");
        }
        return "   \n";
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/actions/runs/52336478672") {
        return {
          id: 52336478672,
          name: "CI",
          status: "completed",
          conclusion: "failure",
          html_url: "https://github.com/acme/app/actions/runs/52336478672",
          check_suite_id: 777888,
        };
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/check-suites/777888/check-runs") {
        return {
          total_count: 2,
          check_runs: [
            {
              id: 161868476354,
              name: "verify",
              status: "completed",
              conclusion: "failure",
              output: { annotations_count: 1 },
            },
            {
              id: 161868476355,
              name: "skip-job",
              status: "completed",
              conclusion: "skipped",
              output: { annotations_count: 0 },
            },
          ],
        };
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/check-runs/161868476354/annotations") {
        return [
          {
            path: ".github",
            start_line: 1,
            annotation_level: "failure",
            message:
              "The job was not started because recent account payments have failed or your spending limit needs to be increased.",
          },
        ];
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const out = (await tool.run(
      { repo: "acme/app", runId: "52336478672", tailLines: 400, maxChars: 1000 },
      { cli } as unknown as ToolContext,
    )) as string;
    assert.ok(out.length <= 1000);
    assert.match(out, /No step logs available for workflow run 52336478672/);
    assert.match(out, /Check run: verify \(conclusion: failure, status: completed\)/);
    assert.match(out, /spending limit needs to be increased/);
    assert.equal(
      calls.some((c) => c[1]?.includes("161868476355/annotations")),
      false,
    );

    mode = "empty";
    calls.length = 0;
    const emptyOut = (await tool.run(
      {
        repo: "acme/app",
        runId: "52336478672",
        jobId: "161868476354",
        tailLines: 400,
        maxChars: 1200,
      },
      { cli } as unknown as ToolContext,
    )) as string;
    assert.match(emptyOut, /spending limit needs to be increased/);
  });

  it("fetches completed failed job logs or reports active status when sibling jobs keep the run in progress", async () => {
    const tool = findTool("github_run_failed_logs");
    let hasFailedJob = true;
    const cli = (async (args: string[]) => {
      if (args[0] === "run" && args[1] === "view") {
        throw new Error(
          "gh exited with code 1: run 52908241541 is still in progress; logs will be available when it is complete",
        );
      }
      if (
        args[0] === "api" &&
        args[1] === "repos/acme/app/actions/runs/52908241541/jobs?per_page=100"
      ) {
        return {
          jobs: hasFailedJob
            ? [
                {
                  id: 901,
                  name: "verify (ubuntu-latest)",
                  status: "completed",
                  conclusion: "failure",
                },
                {
                  id: 902,
                  name: "verify (windows-latest)",
                  status: "in_progress",
                  conclusion: null,
                },
              ]
            : [
                {
                  id: 901,
                  name: "verify (ubuntu-latest)",
                  status: "completed",
                  conclusion: "success",
                },
                {
                  id: 902,
                  name: "verify (windows-latest)",
                  status: "in_progress",
                  conclusion: null,
                },
              ],
        };
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/actions/jobs/901/logs") {
        return "cargo test --locked\nerror[E0308]: mismatched types\n  --> src/lib.rs:42:9\n";
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const partialFail = (await tool.run(
      { repo: "acme/app", runId: "52908241541", tailLines: 100, maxChars: 4000 },
      { cli } as unknown as ToolContext,
    )) as string;
    assert.match(partialFail, /Run 52908241541 still has 1 job\(s\) in progress/);
    assert.match(
      partialFail,
      /Failed job: verify \(ubuntu-latest\) \(job 901, conclusion: failure\)/,
    );
    assert.match(partialFail, /error\[E0308\]: mismatched types/);

    hasFailedJob = false;
    const zeroFail = (await tool.run(
      { repo: "acme/app", runId: "52908241541", tailLines: 100, maxChars: 4000 },
      { cli } as unknown as ToolContext,
    )) as string;
    assert.match(
      zeroFail,
      /Workflow run 52908241541 is still in progress with 0 failed jobs so far \(active: verify \(windows-latest\); completed passing: 1\)\./,
    );
  });
});

describe("github_api_get jq filter and bounded JSON compaction", () => {
  it("passes optional jq filter to gh api and blocks env access", async () => {
    const tool = findTool("github_api_get");
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      return { tag_name: "v1.4.0", target_commitish: "main" };
    }) as unknown as Cli;

    const projected = await tool.run(
      {
        path: "repos/acme/app/releases/latest",
        jq: "{tag_name, target_commitish}",
        paginate: false,
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(projected, { tag_name: "v1.4.0", target_commitish: "main" });
    assert.deepEqual(calls[0], [
      "api",
      "-X",
      "GET",
      "repos/acme/app/releases/latest",
      "--jq",
      "{tag_name, target_commitish}",
    ]);

    // Allows .env property access while blocking bare env / $ENV
    await tool.run({ path: "repos/acme/app/contents/config", jq: ".env", paginate: false }, {
      cli,
    } as unknown as ToolContext);
    await assert.rejects(
      async () =>
        tool.run({ path: "repos/acme/app", jq: "env.GH_TOKEN", paginate: false }, {
          cli,
        } as unknown as ToolContext),
      /environment variables/,
    );
    await assert.rejects(
      async () =>
        tool.run({ path: "repos/acme/app", jq: "$ENV", paginate: false }, {
          cli,
        } as unknown as ToolContext),
      /environment variables/,
    );
  });

  it("compacts oversized release payloads and arrays into valid JSON under 55,000 chars", async () => {
    const tool = findTool("github_api_get");
    const hugeRelease = {
      id: 901,
      tag_name: "v0.9.0",
      target_commitish: "abcdef1234567890abcdef1234567890abcdef12",
      name: "v0.9.0",
      draft: false,
      prerelease: false,
      html_url: "https://github.com/acme/tool/releases/tag/v0.9.0",
      body: `## Changelog\n${"- Detailed release note entry with migration notes\n".repeat(1500)}`,
      assets: Array.from({ length: 45 }, (_, i) => ({
        id: 1000 + i,
        name: `tool-target-${i}.tar.gz`,
        size: 12_345_678,
        browser_download_url: `https://github.com/acme/tool/releases/download/v0.9.0/tool-target-${i}.tar.gz`,
        uploader: {
          login: "github-actions[bot]",
          id: 41898282,
          node_id: "MDM6Qm90NDE4OTgyODI=",
          avatar_url: "https://avatars.githubusercontent.com/in/15368?v=4",
          followers_url: "https://api.github.com/users/github-actions%5Bbot%5D/followers",
          following_url:
            "https://api.github.com/users/github-actions%5Bbot%5D/following{/other_user}",
          html_url: "https://github.com/apps/github-actions",
          type: "Bot",
        },
      })),
    };
    assert.ok(JSON.stringify(hugeRelease, null, 2).length > 60_000);

    const cli = (async () => hugeRelease) as unknown as Cli;
    const result = await tool.run({ path: "repos/acme/tool/releases/latest", paginate: false }, {
      cli,
    } as unknown as ToolContext);
    const rendered = render(result, 60_000);
    assert.ok(rendered.length <= 55_000, `expected <= 55000 chars, got ${rendered.length}`);
    const reparsed = JSON.parse(rendered) as Record<string, unknown>;
    assert.equal(reparsed.tag_name, "v0.9.0");
    assert.equal(reparsed.target_commitish, "abcdef1234567890abcdef1234567890abcdef12");
    assert.equal(reparsed._truncated, true);
    assert.match(String(reparsed.body), /truncated/);

    const hugeArray = Array.from({ length: 120 }, (_, i) => ({
      id: i + 1,
      name: `release-${i + 1}`,
      body: "x".repeat(900),
    }));
    const boundedArray = boundApiGetResponse(hugeArray, 10_000);
    const arrayJson = JSON.stringify(boundedArray, null, 2);
    assert.ok(arrayJson.length <= 10_000);
    const parsedArray = JSON.parse(arrayJson) as {
      items: unknown[];
      truncated: boolean;
      total: number;
      shown: number;
    };
    assert.equal(parsedArray.truncated, true);
    assert.equal(parsedArray.total, 120);
    assert.equal(parsedArray.shown, parsedArray.items.length);
    assert.ok(parsedArray.shown > 0 && parsedArray.shown < 120);
  });
});

describe("release PR lookup vs create race recovery", () => {
  it("recovers via REST pulls query in ensurePromotePr and github_pr_create when pr create reports already exists", async () => {
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/acme/app/compare/main...dev") {
        return {
          ahead_by: 1,
          commits: [{ sha: "abcdef1234567", commit: { message: "feat: ship search" } }],
        };
      }
      if (args[0] === "pr" && args[1] === "list") {
        // Simulates lagging search/list returning empty right before create.
        return [];
      }
      if (args[0] === "pr" && args[1] === "create") {
        throw new Error(
          'gh exited with code 1: a pull request for branch "dev" into branch "main" already exists:\nhttps://github.com/acme/app/pull/151',
        );
      }
      if (
        args[0] === "api" &&
        args[1] === "repos/acme/app/pulls?state=open&head=acme:dev&base=main"
      ) {
        return [
          {
            number: 151,
            html_url: "https://github.com/acme/app/pull/151",
            body: "stale summary",
          },
        ];
      }
      if (args[0] === "pr" && args[1] === "edit") {
        return "https://github.com/acme/app/pull/151\n";
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const promote = await ensurePromotePr(cli, "acme/app");
    assert.deepEqual(promote, {
      number: 151,
      url: "https://github.com/acme/app/pull/151",
      action: "updated",
    });
    assert.ok(
      calls.some((c) => c[1] === "repos/acme/app/pulls?state=open&head=acme:dev&base=main"),
    );

    calls.length = 0;
    const createTool = findTool("github_pr_create");
    const createdOrExisting = await createTool.run(
      {
        repo: "acme/app",
        title: "chore: release",
        body: "## Changes (`dev` → `main`)\n\n- feat: ship search (abcdef1)",
        base: "main",
        head: "dev",
        draft: false,
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(createdOrExisting, {
      url: "https://github.com/acme/app/pull/151",
      repo: "acme/app",
      number: 151,
      draft: false,
      alreadyExists: true,
      updated: true,
      watchCommand: "ops github pr-wait acme/app#151",
    });

    // Newly created PRs expose effective `draft` boolean (default true via callTool, or false when ready).
    const writeTools = toolsForTier(github, "write", loadConfig());
    const prCreateCalls: string[][] = [];
    const directCli = (async (args: string[]) => {
      prCreateCalls.push(args);
      return "https://github.com/acme/app/pull/205\n";
    }) as unknown as Cli;
    const createdDraft = await createTool.run(
      {
        repo: "acme/app",
        title: "feat: add draft visibility",
        body: "Summary",
        base: "dev",
        head: "octocat/feat/draft-flag",
        draft: true,
      },
      { cli: directCli } as unknown as ToolContext,
    );
    assert.deepEqual(createdDraft, {
      url: "https://github.com/acme/app/pull/205",
      repo: "acme/app",
      number: 205,
      draft: true,
      watchCommand: "ops github pr-wait acme/app#205",
    });
    assert.ok(prCreateCalls[0]?.includes("--draft"));

    prCreateCalls.length = 0;
    const createdReady = await createTool.run(
      {
        repo: "acme/app",
        title: "feat: ship ready PR",
        body: "Summary",
        base: "dev",
        head: "octocat/feat/ready-flag",
        draft: false,
      },
      { cli: directCli } as unknown as ToolContext,
    );
    assert.deepEqual(createdReady, {
      url: "https://github.com/acme/app/pull/205",
      repo: "acme/app",
      number: 205,
      draft: false,
      watchCommand: "ops github pr-wait acme/app#205",
    });
    assert.ok(!prCreateCalls[0]?.includes("--draft"));
    assert.ok(writeTools.some((t) => t.name === "github_pr_create"));
  });
});

describe("github_repo_create push diagnostics", () => {
  it("surfaces underlying git push stderr instead of swallowing it", async () => {
    const tool = findTool("github_repo_create");
    const dir = mkdtempSync(join(tmpdir(), "ops-gh-create-src-"));
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
      "GIT_PREFIX",
    ]) {
      delete cleanEnv[k];
    }
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: dir, env: cleanEnv, windowsHide: true, encoding: "utf8" });

    try {
      git("init", "-b", "main");
      git("config", "user.name", "CI");
      git("config", "user.email", "ci@example.com");
      writeFileSync(join(dir, "README.md"), "# demo\n");
      git("add", "README.md");
      git("commit", "-m", "chore: initial commit");
      // Point origin at the matching slug, then override pushurl to an unreachable local path so git push emits a clear fatal stderr.
      git("remote", "add", "origin", "https://github.com/acme/demo.git");
      git("remote", "set-url", "--push", "origin", join(dir, "missing-bare-remote.git"));

      const calls: string[][] = [];
      const cli = (async (args: string[]) => {
        calls.push(args);
        return "https://github.com/acme/demo\n";
      }) as unknown as Cli;

      await assert.rejects(
        async () =>
          tool.run(
            {
              name: "demo",
              owner: "acme",
              visibility: "private",
              source: dir,
            },
            { cli, provider: { scope: {} } } as unknown as ToolContext,
          ),
        /Created repository acme\/demo, but pushing initial main failed.*does not appear to be a git repository/s,
      );
      assert.deepEqual(calls[0], ["repo", "create", "acme/demo", "--private"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("github_api_get percent-encoded refs, query hint, and traversal hardening", () => {
  it("allows percent-encoded branch slashes while rejecting embedded query strings and traversal", async () => {
    const tool = findTool("github_api_get");
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      return { name: "octocat/feat/chess-benchmark", protected: false };
    }) as unknown as Cli;

    assert.deepEqual(
      validateApiGetPath("/repos/acme/app/branches/octocat%2Ffeat%2Fchess-benchmark"),
      {
        cleanPath: "repos/acme/app/branches/octocat%2Ffeat%2Fchess-benchmark",
        decodedPath: "repos/acme/app/branches/octocat/feat/chess-benchmark",
      },
    );

    const out = await tool.run(
      {
        path: "repos/acme/app/branches/octocat%2Ffeat%2Fchess-benchmark",
        paginate: false,
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(out, { name: "octocat/feat/chess-benchmark", protected: false });
    assert.deepEqual(calls[0], [
      "api",
      "-X",
      "GET",
      "repos/acme/app/branches/octocat%2Ffeat%2Fchess-benchmark",
    ]);

    // Full MCP callTool schema validation directs '?' in path (even with ':' and '+' in query) to `query`.
    const cfg = loadConfig();
    const readTools = toolsForTier(github, "read", cfg);
    await assert.rejects(
      () =>
        callTool(
          github,
          readTools,
          "github_api_get",
          { path: "repos/acme/app/git/trees/main?recursive=1" },
          cfg,
        ),
      /Do not include a query string \('\?'\) in path; pass query parameters in the separate `query` object/,
    );
    await assert.rejects(
      () =>
        callTool(
          github,
          readTools,
          "github_api_get",
          { path: "search/issues?q=repo:acme/app+is:open" },
          cfg,
        ),
      /separate `query` object/,
    );
    await assert.rejects(
      () =>
        callTool(
          github,
          readTools,
          "github_api_get",
          { path: "repos/acme/app/commits%3Fper_page=5" },
          cfg,
        ),
      /separate `query` object/,
    );

    // Rejects literal, percent-encoded, and double-encoded traversal, backslashes, control bytes, and invalid escapes.
    for (const [badPath, pattern] of [
      ["repos/../user", /must not contain '\.\.'/],
      ["repos/%2e%2e/user", /must not contain '\.\.'/],
      ["repos/%2E./user", /must not contain '\.\.'/],
      ["repos/%252e%252e/user", /must not contain '\.\.'/],
      ["repos/acme%2f..%2fevil/app", /must not contain '\.\.'/],
      ["repos/./acme/app", /'\.' traversal/],
      ["repos/%2e/acme/app", /'\.' traversal/],
      ["repos\\acme\\app", /backslashes/],
      ["repos/acme%5capp", /backslashes/],
      ["repos/acme%255capp", /backslashes/],
      ["repos/acme/app%00", /control characters/],
      ["repos/acme/app%1f", /control characters/],
      ["repos/acme/app%7f", /control characters/],
      ["repos/acme/app%2500", /control characters/],
      ["repos/acme/app%ZZ", /Invalid percent-encoding/],
      ["repos/acme/app/%c0%ae", /Invalid UTF-8 percent-encoding/],
      ["repos/acme/app/branches/octocat%252Ffeat", /double-encoded/],
      ["//evil.example/repos/acme/app", /relative GitHub REST endpoint/],
      ["repos/acme/app/actions/%73ecrets/NPM_TOKEN", /blocked by policy/],
      ["repos/acme/app/actions%2Fsecrets%2FNPM_TOKEN", /blocked by policy/],
    ] as const) {
      assert.throws(() => validateApiGetPath(badPath), pattern, `expected rejection on ${badPath}`);
    }
  });

  it("enforces owner scope even when repos/owner segments are percent-encoded", async () => {
    const scopedCfg = deepMerge(loadConfig(), {
      providers: { github: { scope: { owners: ["acme"] } } },
    });
    const readTools = toolsForTier(github, "read", scopedCfg);
    for (const encodedEvil of ["repos/other/app", "repos%2Fother%2Fapp", "%72epos/%6fther/app"]) {
      await assert.rejects(
        () => callTool(github, readTools, "github_api_get", { path: encodedEvil }, scopedCfg),
        /Scope policy: owner "other" is not in/,
      );
    }
  });
});

describe("github_repo_rename", () => {
  it("renames repositories via REST PATCH including case-only renames and verifies exact returned casing", async () => {
    assert.equal(
      repoRenameConfirmFor("acme/LLM_Eval", "llm-eval"),
      "rename:acme/LLM_Eval->llm-eval",
    );

    const tool = findTool("github_repo_rename");
    const calls: string[][] = [];
    let mockResponse: Record<string, unknown> = {
      id: 424242,
      name: "llm_eval",
      full_name: "Acme/llm_eval",
      html_url: "https://github.com/Acme/llm_eval",
    };
    const cli = (async (args: string[]) => {
      calls.push(args);
      return mockResponse;
    }) as unknown as Cli;

    // Confirmation mismatch fails before calling gh.
    await assert.rejects(
      async () =>
        tool.run(
          { repo: "acme/LLM_Eval", newName: "llm_eval", confirm: "rename:acme/LLM_Eval->wrong" },
          { cli } as unknown as ToolContext,
        ),
      /Confirmation mismatch.*rename:acme\/LLM_Eval->llm_eval/,
    );
    assert.equal(calls.length, 0);

    // Identical-case unchanged name is rejected before calling gh.
    await assert.rejects(
      async () =>
        tool.run(
          {
            repo: "acme/LLM_Eval",
            newName: "LLM_Eval",
            confirm: "rename:acme/LLM_Eval->LLM_Eval",
          },
          { cli } as unknown as ToolContext,
        ),
      /already has the exact name/,
    );
    assert.equal(calls.length, 0);

    // Rejects '.', '..', and '.git' suffixes.
    for (const badName of [".", "..", "demo.git"]) {
      await assert.rejects(
        async () =>
          tool.run(
            {
              repo: "acme/LLM_Eval",
              newName: badName,
              confirm: `rename:acme/LLM_Eval->${badName}`,
            },
            { cli } as unknown as ToolContext,
          ),
        /Invalid newName/,
      );
    }
    assert.equal(calls.length, 0);

    // Case-only rename succeeds via PATCH repos/${repo} -f name=${newName} and preserves ID.
    const renamed = await tool.run(
      {
        repo: "acme/LLM_Eval",
        newName: "llm_eval",
        confirm: "rename:acme/LLM_Eval->llm_eval",
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(calls[0], [
      "api",
      "-X",
      "PATCH",
      "repos/acme/LLM_Eval",
      "-f",
      "name=llm_eval",
    ]);
    assert.deepEqual(renamed, {
      previousRepo: "acme/LLM_Eval",
      id: 424242,
      name: "llm_eval",
      full_name: "Acme/llm_eval",
      html_url: "https://github.com/Acme/llm_eval",
    });

    // Fails closed if GitHub returns mismatched casing on name or full_name.
    mockResponse = {
      id: 424242,
      name: "LLM_Eval",
      full_name: "acme/LLM_Eval",
      html_url: "https://github.com/acme/LLM_Eval",
    };
    await assert.rejects(
      async () =>
        tool.run(
          {
            repo: "acme/LLM_Eval",
            newName: "llm_eval",
            confirm: "rename:acme/LLM_Eval->llm_eval",
          },
          { cli } as unknown as ToolContext,
        ),
      /GitHub rename verification failed/,
    );

    // Enforces owner scope in callTool.
    const scopedCfg = deepMerge(loadConfig(), {
      providers: { github: { scope: { owners: ["acme"] } } },
    });
    const writeTools = toolsForTier(github, "write", scopedCfg);
    await assert.rejects(
      () =>
        callTool(
          github,
          writeTools,
          "github_repo_rename",
          {
            repo: "other/app",
            newName: "app-v2",
            confirm: "rename:other/app->app-v2",
          },
          scopedCfg,
        ),
      /Scope policy: owner "other" is not in/,
    );
  });
});

describe("github_secret_set_from_bitwarden", () => {
  it("validates secret names, confirmations, field selectors, and locked vault diagnostics", async () => {
    assert.equal(repoSecretConfirmFor("acme/app", "NPM_TOKEN"), "secret:acme/app:NPM_TOKEN");
    assert.deepEqual(parseBitwardenFieldSelector("password"), {
      kind: "password",
      label: "password",
    });
    assert.deepEqual(parseBitwardenFieldSelector("custom: API_TOKEN "), {
      kind: "custom",
      fieldName: "API_TOKEN",
      label: "custom:API_TOKEN",
    });
    assert.throws(() => parseBitwardenFieldSelector("custom:   "), /non-empty custom field/);
    assert.throws(() => parseBitwardenFieldSelector("totp"), /must be "password"/);

    const ghCalls: Array<{ args: string[]; input?: string | undefined }> = [];
    const cli = (async (args: string[], opts?: { input?: string }) => {
      ghCalls.push({ args, input: opts?.input });
      return "";
    }) as unknown as Cli;

    await assert.rejects(
      () =>
        provisionSecretFromBitwarden(
          {
            repo: "acme/app",
            secretName: "GITHUB_SECRET",
            bitwardenItemId: "11111111-2222-3333-4444-555555555555",
            bitwardenField: "password",
            app: "actions",
            confirm: "secret:acme/app:GITHUB_SECRET",
          },
          cli,
        ),
      /reserves the GITHUB_ prefix/,
    );

    await assert.rejects(
      () =>
        provisionSecretFromBitwarden(
          {
            repo: "acme/app",
            secretName: "NPM_TOKEN",
            bitwardenItemId: "11111111-2222-3333-4444-555555555555",
            bitwardenField: "password",
            app: "actions",
            confirm: "wrong",
          },
          cli,
        ),
      /Confirmation mismatch.*secret:acme\/app:NPM_TOKEN/,
    );

    const emptyOpsHome = mkdtempSync(join(tmpdir(), "ops-gh-bw-locked-"));
    try {
      await assert.rejects(
        () =>
          provisionSecretFromBitwarden(
            {
              repo: "acme/app",
              secretName: "NPM_TOKEN",
              bitwardenItemId: "11111111-2222-3333-4444-555555555555",
              bitwardenField: "password",
              app: "actions",
              confirm: "secret:acme/app:NPM_TOKEN",
            },
            cli,
            { env: { OPS_HOME: emptyOpsHome } },
          ),
        /Bitwarden vault is locked.*Run `ops bitwarden unlock` in your terminal/,
      );
      assert.equal(ghCalls.length, 0);
    } finally {
      rmSync(emptyOpsHome, { recursive: true, force: true });
    }
  });

  it("spawns bw with BW_SESSION in env (never argv), pipes secrets over stdin to gh secret set, and never leaks secret bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-gh-bw-live-"));
    const opsDir = join(dir, "ops-home");
    const binDir = join(dir, "bin");
    const logPath = join(dir, "bw-invocation.json");
    mkdirSync(opsDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const superSecretPassword = "bw-ultra-secret-pw-998877665544332211";
    const superSecretCustom = "bw-custom-deploy-token-aabbccddeeff0011";
    const sessionToken = "bw-live-session-token-xyz";
    writeFileSync(join(opsDir, "bitwarden.session"), `${sessionToken}\n`, { mode: 0o600 });

    const bwScript = `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const mode = process.env.FAKE_BW_MODE || "ok";
writeFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  argv: process.argv.slice(2),
  hasSessionEnv: process.env.BW_SESSION === ${JSON.stringify(sessionToken)},
}));
if (mode === "locked") {
  process.stderr.write("Vault is locked.\\n");
  process.exit(1);
}
if (mode === "bad-json") {
  process.stdout.write("not-json:" + ${JSON.stringify(superSecretPassword)});
  process.exit(0);
}
process.stdout.write(JSON.stringify({
  id: "11111111-2222-3333-4444-555555555555",
  notes: "multi-line\\nsecret-note",
  login: {
    username: "deploy-bot",
    password: ${JSON.stringify(superSecretPassword)},
  },
  fields: [
    { name: "NPM_TOKEN", value: ${JSON.stringify(superSecretCustom)} },
    { name: "EMPTY_FIELD", value: "" },
  ],
}));
`;
    const bwMjsPath = join(binDir, "bw.mjs");
    writeFileSync(bwMjsPath, bwScript, { encoding: "utf8", mode: 0o755 });
    const bwPosixPath = join(binDir, "bw");
    writeFileSync(bwPosixPath, bwScript, { encoding: "utf8", mode: 0o755 });
    try {
      chmodSync(bwPosixPath, 0o755);
    } catch {
      // Windows ignores POSIX mode bits.
    }
    writeFileSync(join(binDir, "bw.cmd"), '@node "%~dp0\\bw.mjs" %*\r\n', "utf8");

    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      OPS_HOME: opsDir,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
    };
    delete baseEnv.BW_SESSION;

    try {
      const ghCalls: Array<{ args: string[]; input?: string | undefined }> = [];
      let failGhWithEcho = false;
      const cli = (async (args: string[], opts?: { input?: string }) => {
        ghCalls.push({ args, input: opts?.input });
        if (failGhWithEcho) {
          throw new Error(`gh failed while processing ${opts?.input ?? ""}`);
        }
        return "✓ Set Actions secret NPM_TOKEN for acme/app\n";
      }) as unknown as Cli;

      // 1. Password field -> Actions secret
      const resPw = await provisionSecretFromBitwarden(
        {
          repo: "acme/app",
          secretName: "DEPLOY_PASSWORD",
          bitwardenItemId: "11111111-2222-3333-4444-555555555555",
          bitwardenField: "password",
          app: "actions",
          confirm: "secret:acme/app:DEPLOY_PASSWORD",
        },
        cli,
        { env: baseEnv },
      );
      assert.deepEqual(resPw, {
        repo: "acme/app",
        secretName: "DEPLOY_PASSWORD",
        app: "actions",
        sourceItemId: "11111111-2222-3333-4444-555555555555",
        sourceField: "password",
        updated: true,
      });
      assert.equal(JSON.stringify(resPw).includes(superSecretPassword), false);
      assert.equal(JSON.stringify(resPw).includes(String(superSecretPassword.length)), false);
      assert.deepEqual(ghCalls[0], {
        args: ["secret", "set", "DEPLOY_PASSWORD", "--repo", "acme/app", "--app", "actions"],
        input: superSecretPassword,
      });

      const logged = JSON.parse(readFileSync(logPath, "utf8")) as {
        argv: string[];
        hasSessionEnv: boolean;
      };
      assert.equal(logged.hasSessionEnv, true);
      assert.deepEqual(logged.argv, [
        "--nointeraction",
        "get",
        "item",
        "11111111-2222-3333-4444-555555555555",
      ]);
      assert.equal(
        logged.argv.some((a) => a.includes("session") || a.includes(sessionToken)),
        false,
      );

      // 2. Custom field -> Dependabot secret
      ghCalls.length = 0;
      const resCustom = await provisionSecretFromBitwarden(
        {
          repo: "acme/app",
          secretName: "NPM_TOKEN",
          bitwardenItemId: "11111111-2222-3333-4444-555555555555",
          bitwardenField: "custom:NPM_TOKEN",
          app: "dependabot",
          confirm: "secret:acme/app:NPM_TOKEN",
        },
        cli,
        { env: baseEnv },
      );
      assert.deepEqual(resCustom, {
        repo: "acme/app",
        secretName: "NPM_TOKEN",
        app: "dependabot",
        sourceItemId: "11111111-2222-3333-4444-555555555555",
        sourceField: "custom:NPM_TOKEN",
        updated: true,
      });
      assert.deepEqual(ghCalls[0], {
        args: ["secret", "set", "NPM_TOKEN", "--repo", "acme/app", "--app", "dependabot"],
        input: superSecretCustom,
      });

      // 3. Empty or missing custom field never leaks other item secrets
      await assert.rejects(
        () =>
          provisionSecretFromBitwarden(
            {
              repo: "acme/app",
              secretName: "EMPTY_SECRET",
              bitwardenItemId: "11111111-2222-3333-4444-555555555555",
              bitwardenField: "custom:EMPTY_FIELD",
              app: "actions",
              confirm: "secret:acme/app:EMPTY_SECRET",
            },
            cli,
            { env: baseEnv },
          ),
        /empty or missing "custom:EMPTY_FIELD"/,
      );

      // 4. Malformed JSON from bw never leaks stdout secret bytes
      await assert.rejects(async () => {
        try {
          await provisionSecretFromBitwarden(
            {
              repo: "acme/app",
              secretName: "DEPLOY_PASSWORD",
              bitwardenItemId: "11111111-2222-3333-4444-555555555555",
              bitwardenField: "password",
              app: "actions",
              confirm: "secret:acme/app:DEPLOY_PASSWORD",
            },
            cli,
            { env: { ...baseEnv, FAKE_BW_MODE: "bad-json" } },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          assert.equal(msg.includes(superSecretPassword), false);
          throw err;
        }
      }, /did not return valid JSON/);

      // 5. Locked vault reported by bw CLI maps to ops bitwarden unlock guidance
      await assert.rejects(
        () =>
          provisionSecretFromBitwarden(
            {
              repo: "acme/app",
              secretName: "DEPLOY_PASSWORD",
              bitwardenItemId: "11111111-2222-3333-4444-555555555555",
              bitwardenField: "password",
              app: "actions",
              confirm: "secret:acme/app:DEPLOY_PASSWORD",
            },
            cli,
            { env: { ...baseEnv, FAKE_BW_MODE: "locked" } },
          ),
        /Bitwarden vault is locked.*Run `ops bitwarden unlock` in your terminal/,
      );

      // 6. Scrubs secret value even if gh CLI error unexpectedly echoes stdin
      failGhWithEcho = true;
      await assert.rejects(async () => {
        try {
          await provisionSecretFromBitwarden(
            {
              repo: "acme/app",
              secretName: "DEPLOY_PASSWORD",
              bitwardenItemId: "11111111-2222-3333-4444-555555555555",
              bitwardenField: "password",
              app: "actions",
              confirm: "secret:acme/app:DEPLOY_PASSWORD",
            },
            cli,
            { env: baseEnv },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          assert.equal(msg.includes(superSecretPassword), false);
          throw err;
        }
      }, /\[REDACTED\]/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("GitHub Discussions tools and github_repo_fork", () => {
  const categories = [
    { id: "DIC_general", name: "General", slug: "general", isAnswerable: false },
    { id: "DIC_qa", name: "Q&A", slug: "q-a", isAnswerable: true },
  ];

  it("resolves discussion categories by slug then case-insensitive name", () => {
    assert.equal(resolveDiscussionCategory(categories, "q-a").id, "DIC_qa");
    assert.equal(resolveDiscussionCategory(categories, "q&a").id, "DIC_qa");
    assert.equal(resolveDiscussionCategory(categories, "GENERAL").id, "DIC_general");
    assert.throws(
      () => resolveDiscussionCategory(categories, "unknown"),
      /not found.*Available categories: general \(General\), q-a \(Q&A\)/,
    );
  });

  it("builds scoped discussion search queries and rejects repo: overrides", () => {
    assert.equal(
      buildDiscussionSearchQuery({
        repo: "fastapi/fastapi",
        search: "is:unanswered",
        categorySlug: "q-a",
        orderBy: "UPDATED_AT",
        direction: "DESC",
      }),
      "repo:fastapi/fastapi category:q-a sort:updated-desc is:unanswered",
    );
    assert.equal(
      buildDiscussionSearchQuery({
        repo: "fastapi/fastapi",
        search: "sort:created-asc pydantic",
        orderBy: "UPDATED_AT",
        direction: "DESC",
      }),
      "repo:fastapi/fastapi sort:created-asc pydantic",
    );
    assert.throws(
      () =>
        buildDiscussionSearchQuery({
          repo: "fastapi/fastapi",
          search: "repo:other/repo bug",
          orderBy: "UPDATED_AT",
          direction: "DESC",
        }),
      /use the `repo` parameter/,
    );
    assert.throws(
      () =>
        buildDiscussionSearchQuery({
          repo: "fastapi/fastapi",
          search: "(org:other) bug",
          orderBy: "UPDATED_AT",
          direction: "DESC",
        }),
      /use the `repo` parameter/,
    );
    assert.throws(
      () =>
        buildDiscussionSearchQuery({
          repo: "fastapi/fastapi",
          search: "bug OR feature",
          orderBy: "UPDATED_AT",
          direction: "DESC",
        }),
      /Boolean 'OR' is not allowed/,
    );
  });

  it("lists discussions directly and with category/search filters via gh api graphql", async () => {
    const tool = findTool("github_discussion_list");
    assert.equal(tool.tier, "read");
    const calls: Array<{
      args: string[];
      payload: { query: string; variables: Record<string, unknown> };
    }> = [];

    const cli = (async (args: string[], opts?: { input?: string }) => {
      const payload = JSON.parse(opts?.input ?? "{}") as {
        query: string;
        variables: Record<string, unknown>;
      };
      calls.push({ args, payload });
      if (
        payload.query.includes("discussionCategories") &&
        !payload.query.includes("discussions(") &&
        !payload.query.includes("search(")
      ) {
        return {
          data: {
            repository: {
              id: "R_1",
              hasDiscussionsEnabled: true,
              discussionCategories: { nodes: categories },
            },
          },
        };
      }
      if (payload.query.includes("search(")) {
        return {
          data: {
            repository: {
              hasDiscussionsEnabled: true,
              discussionCategories: { nodes: categories },
            },
            search: {
              discussionCount: 1,
              nodes: [
                {
                  id: "D_2",
                  number: 42,
                  title: "Unanswered question",
                  url: "https://github.com/acme/app/discussions/42",
                  createdAt: "2026-12-01T00:00:00Z",
                  updatedAt: "2026-12-02T00:00:00Z",
                  isAnswered: false,
                  author: { login: "alice" },
                  category: { id: "DIC_qa", name: "Q&A", slug: "q-a" },
                  comments: { totalCount: 3 },
                  labels: { nodes: [{ name: "question" }] },
                },
              ],
            },
          },
        };
      }
      return {
        data: {
          repository: {
            hasDiscussionsEnabled: true,
            discussionCategories: { nodes: categories },
            discussions: {
              totalCount: 1,
              nodes: [
                {
                  id: "D_1",
                  number: 10,
                  title: "Roadmap proposal",
                  url: "https://github.com/acme/app/discussions/10",
                  createdAt: "2026-12-01T00:00:00Z",
                  updatedAt: "2026-12-05T00:00:00Z",
                  isAnswered: true,
                  author: { login: "bob" },
                  category: { id: "DIC_general", name: "General", slug: "general" },
                  comments: { totalCount: 5 },
                  labels: { nodes: [{ name: "enhancement" }] },
                },
              ],
            },
          },
        },
      };
    }) as unknown as Cli;

    const direct = (await tool.run(
      { repo: "acme/app", orderBy: "UPDATED_AT", direction: "DESC", limit: 20 },
      { cli } as unknown as ToolContext,
    )) as {
      discussions: Array<Record<string, unknown>>;
      discussionCategories: unknown[];
      totalCount: number;
    };
    assert.deepEqual(calls[0]?.args, ["api", "graphql", "--input", "-"]);
    assert.equal(direct.totalCount, 1);
    assert.equal(direct.discussionCategories.length, 2);
    assert.deepEqual(direct.discussions[0], {
      number: 10,
      id: "D_1",
      title: "Roadmap proposal",
      url: "https://github.com/acme/app/discussions/10",
      category: { id: "DIC_general", name: "General", slug: "general" },
      author: "bob",
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-05T00:00:00Z",
      isAnswered: true,
      commentsCount: 5,
      labels: ["enhancement"],
    });

    calls.length = 0;
    const searched = (await tool.run(
      {
        repo: "acme/app",
        category: "Q&A",
        search: "is:unanswered",
        orderBy: "CREATED_AT",
        direction: "ASC",
        limit: 10,
      },
      { cli } as unknown as ToolContext,
    )) as { discussions: Array<{ number: number }>; totalCount: number };
    assert.equal(calls.length, 2);
    assert.equal(
      calls[1]?.payload.variables.searchQuery,
      "repo:acme/app category:q-a sort:created-asc is:unanswered",
    );
    assert.equal(searched.totalCount, 1);
    assert.equal(searched.discussions[0]?.number, 42);
  });

  it("views a single discussion with comments, replies, and pagination cursor", async () => {
    const tool = findTool("github_discussion_view");
    assert.equal(tool.tier, "read");
    const cli = (async (_args: string[], opts?: { input?: string }) => {
      const payload = JSON.parse(opts?.input ?? "{}") as { variables: Record<string, unknown> };
      assert.equal(payload.variables.number, 42);
      assert.equal(payload.variables.commentsLimit, 20);
      assert.equal(payload.variables.repliesLimit, 10);
      return {
        data: {
          repository: {
            discussion: {
              id: "D_42",
              number: 42,
              title: "Support feature X",
              body: "Proposal body",
              url: "https://github.com/acme/app/discussions/42",
              createdAt: "2026-12-01T00:00:00Z",
              updatedAt: "2026-12-02T00:00:00Z",
              isAnswered: false,
              authorAssociation: "CONTRIBUTOR",
              author: { login: "alice" },
              category: { id: "DIC_qa", name: "Q&A", slug: "q-a" },
              labels: { nodes: [{ name: "feature" }] },
              comments: {
                totalCount: 1,
                pageInfo: { hasNextPage: true, endCursor: "CURSOR_1" },
                nodes: [
                  {
                    id: "DC_1",
                    author: { login: "maintainer" },
                    authorAssociation: "MEMBER",
                    body: "Looks good",
                    createdAt: "2026-12-01T12:00:00Z",
                    isMinimized: false,
                    minimizedReason: null,
                    replies: {
                      totalCount: 1,
                      nodes: [
                        {
                          id: "DC_2",
                          author: { login: "alice" },
                          authorAssociation: "CONTRIBUTOR",
                          body: "Thanks!",
                          createdAt: "2026-12-01T13:00:00Z",
                          isMinimized: true,
                          minimizedReason: "RESOLVED",
                        },
                      ],
                    },
                  },
                ],
              },
            },
          },
        },
      };
    }) as unknown as Cli;

    const view = (await tool.run(
      { repo: "acme/app", number: 42, commentsLimit: 20, repliesLimit: 10 },
      { cli } as unknown as ToolContext,
    )) as {
      id: string;
      authorAssociation: string;
      commentsPageInfo: { hasNextPage: boolean; endCursor: string | null };
      comments: Array<{
        id: string;
        replies: Array<{ id: string; minimizedReason: string | null }>;
      }>;
    };
    assert.equal(view.id, "D_42");
    assert.equal(view.authorAssociation, "CONTRIBUTOR");
    assert.deepEqual(view.commentsPageInfo, { hasNextPage: true, endCursor: "CURSOR_1" });
    assert.equal(view.comments[0]?.id, "DC_1");
    assert.equal(view.comments[0]?.replies[0]?.id, "DC_2");
    assert.equal(view.comments[0]?.replies[0]?.minimizedReason, "RESOLVED");
  });

  it("creates a discussion and posts comments or threaded replies via GraphQL", async () => {
    const createTool = findTool("github_discussion_create");
    const commentTool = findTool("github_discussion_comment");
    assert.equal(createTool.tier, "write");
    assert.equal(commentTool.tier, "write");

    let discussionsEnabled = true;
    const mutations: Array<Record<string, unknown>> = [];
    const cli = (async (_args: string[], opts?: { input?: string }) => {
      const payload = JSON.parse(opts?.input ?? "{}") as {
        query: string;
        variables: Record<string, unknown>;
      };
      if (payload.query.includes("discussionCategories")) {
        return {
          data: {
            repository: {
              id: "R_123",
              hasDiscussionsEnabled: discussionsEnabled,
              discussionCategories: { nodes: categories },
            },
          },
        };
      }
      if (payload.query.includes("createDiscussion")) {
        mutations.push(payload.variables);
        return {
          data: {
            createDiscussion: {
              discussion: {
                id: "D_99",
                number: 99,
                title: payload.variables.title,
                url: "https://github.com/acme/app/discussions/99",
                category: { id: "DIC_qa", name: "Q&A", slug: "q-a" },
              },
            },
          },
        };
      }
      if (payload.query.includes("discussion(number:")) {
        return { data: { repository: { discussion: { id: "D_99" } } } };
      }
      if (payload.query.includes("addDiscussionComment")) {
        mutations.push(payload.variables);
        return {
          data: {
            addDiscussionComment: {
              comment: {
                id: "DC_new",
                url: "https://github.com/acme/app/discussions/99#discussioncomment-1",
                createdAt: "2026-12-30T00:00:00Z",
              },
            },
          },
        };
      }
      throw new Error("Unexpected GraphQL query");
    }) as unknown as Cli;

    const created = await createTool.run(
      { repo: "acme/app", category: "Q&A", title: "New idea", body: "Details" },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(created, {
      number: 99,
      id: "D_99",
      url: "https://github.com/acme/app/discussions/99",
      title: "New idea",
      category: { id: "DIC_qa", name: "Q&A", slug: "q-a" },
    });
    assert.equal(mutations[0]?.categoryId, "DIC_qa");

    const reply = await commentTool.run(
      { repo: "acme/app", number: 99, body: "Threaded reply", replyToId: "DC_1" },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(reply, {
      id: "DC_new",
      url: "https://github.com/acme/app/discussions/99#discussioncomment-1",
      createdAt: "2026-12-30T00:00:00Z",
    });
    assert.deepEqual(mutations[1]?.input, {
      discussionId: "D_99",
      body: "Threaded reply",
      replyToId: "DC_1",
    });

    discussionsEnabled = false;
    await assert.rejects(
      async () =>
        createTool.run({ repo: "acme/app", category: "general", title: "T", body: "B" }, {
          cli,
        } as unknown as ToolContext),
      /Discussions are not enabled/,
    );
  });

  it("serializes concurrent Discussion GraphQL mutations with burst spacing while keeping queries parallel", async () => {
    const createTool = findTool("github_discussion_create");
    const commentTool = findTool("github_discussion_comment");
    let clockMs = 1_000;
    const sleeps: number[] = [];
    resetGraphqlMutationState({
      spacingMs: 350,
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
    });

    let inFlightMutations = 0;
    let maxInFlightMutations = 0;
    const mutationOrder: string[] = [];

    try {
      const cli = (async (_args: string[], opts?: { input?: string }) => {
        const payload = JSON.parse(opts?.input ?? "{}") as {
          query: string;
          variables: Record<string, unknown>;
        };
        if (payload.query.includes("discussionCategories")) {
          await Promise.resolve();
          return {
            data: {
              repository: {
                id: "R_123",
                hasDiscussionsEnabled: true,
                discussionCategories: { nodes: categories },
              },
            },
          };
        }
        if (payload.query.includes("discussion(number:")) {
          await Promise.resolve();
          return { data: { repository: { discussion: { id: "D_99" } } } };
        }
        // Mutation path: verify zero concurrent overlap even when 4 tools fire via Promise.all.
        inFlightMutations += 1;
        maxInFlightMutations = Math.max(maxInFlightMutations, inFlightMutations);
        await new Promise((resolve) => setImmediate(resolve));
        clockMs += 50;
        inFlightMutations -= 1;

        if (payload.query.includes("createDiscussion")) {
          mutationOrder.push(`create:${String(payload.variables.title)}`);
          return {
            data: {
              createDiscussion: {
                discussion: {
                  id: "D_100",
                  number: 100,
                  title: payload.variables.title,
                  url: "https://github.com/acme/app/discussions/100",
                  category: { id: "DIC_qa", name: "Q&A", slug: "q-a" },
                },
              },
            },
          };
        }
        if (payload.query.includes("addDiscussionComment")) {
          const input = payload.variables.input as { body?: string };
          mutationOrder.push(`comment:${String(input.body)}`);
          return {
            data: {
              addDiscussionComment: {
                comment: {
                  id: `DC_${mutationOrder.length}`,
                  url: "https://github.com/acme/app/discussions/99#discussioncomment-x",
                  createdAt: "2026-12-31T00:00:00Z",
                },
              },
            },
          };
        }
        throw new Error("Unexpected GraphQL query");
      }) as unknown as Cli;

      const ctx = { cli } as unknown as ToolContext;
      const results = await Promise.all([
        commentTool.run({ repo: "acme/app", number: 99, body: "c1" }, ctx),
        commentTool.run({ repo: "acme/app", number: 99, body: "c2" }, ctx),
        commentTool.run({ repo: "acme/app", number: 99, body: "c3" }, ctx),
        createTool.run({ repo: "acme/app", category: "q-a", title: "d1", body: "body" }, ctx),
      ]);

      assert.equal(results.length, 4);
      assert.equal(maxInFlightMutations, 1);
      assert.equal(mutationOrder.length, 4);
      assert.deepEqual(sleeps, [350, 350, 350]);
    } finally {
      resetGraphqlMutationState();
    }
  });

  it("forks upstream repositories and enforces org owner scope without blocking upstream owners", async () => {
    const forkTool = findTool("github_repo_fork");
    assert.equal(forkTool.tier, "write");
    const calls: Array<{ args: string[]; input?: string | undefined }> = [];
    const cli = (async (args: string[], opts?: { input?: string }) => {
      calls.push({ args, input: opts?.input });
      return {
        full_name: "my-org/custom-fastapi",
        html_url: "https://github.com/my-org/custom-fastapi",
        default_branch: "master",
      };
    }) as unknown as Cli;

    const forked = await forkTool.run(
      {
        repo: "fastapi/fastapi",
        org: "my-org",
        name: "custom-fastapi",
        defaultBranchOnly: true,
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(forked, {
      fullName: "my-org/custom-fastapi",
      url: "https://github.com/my-org/custom-fastapi",
      defaultBranch: "master",
    });
    assert.deepEqual(calls[0]?.args, [
      "api",
      "-X",
      "POST",
      "repos/fastapi/fastapi/forks",
      "--input",
      "-",
    ]);
    assert.deepEqual(JSON.parse(calls[0]?.input ?? "{}"), {
      organization: "my-org",
      name: "custom-fastapi",
      default_branch_only: true,
    });

    await assert.rejects(
      async () =>
        forkTool.run({ repo: "fastapi/fastapi", name: "bad.git", defaultBranchOnly: false }, {
          cli,
        } as unknown as ToolContext),
      /must not be "\.", "\.\.", or end with "\.git"/,
    );

    await assert.rejects(
      async () =>
        forkTool.run({ repo: "fastapi/..", defaultBranchOnly: false }, {
          cli,
        } as unknown as ToolContext),
      /Invalid repo "\.\."/,
    );

    // Scope check requires target org when scope.owners is configured, permits external upstream repo when org is allowed, and blocks disallowed target orgs.
    const cfg = deepMerge(loadConfig(), {
      providers: { github: { scope: { owners: ["allowed-org"] } } },
    });
    assert.match(
      String(
        (await forkTool.scope?.(
          { repo: "fastapi/fastapi", defaultBranchOnly: false },
          cfg.providers.github as never,
          { cfg } as unknown as ToolContext,
        )) ?? "",
      ),
      /org is required when providers\.github\.scope\.owners is configured/,
    );
    assert.equal(
      forkTool.scope?.(
        { repo: "fastapi/fastapi", org: "allowed-org", defaultBranchOnly: false },
        cfg.providers.github as never,
        { cfg } as unknown as ToolContext,
      ),
      undefined,
    );
    const writeTools = toolsForTier(github, "write", cfg);
    await assert.rejects(
      () =>
        callTool(
          github,
          writeTools,
          "github_repo_fork",
          { repo: "fastapi/fastapi", org: "other-org" },
          cfg,
        ),
      /Scope policy: owner "other-org" is not in/,
    );
  });
});

describe("github_pr_create, github_pr_edit, and github_pr_merge branch-policy diagnostics", () => {
  it("defaults draft to true in github_pr_create and returns watchCommand on ready transition with pending checks (RPT-0133, RPT-0139)", async () => {
    const createTool = findTool("github_pr_create");
    const createArgs: string[][] = [];
    const createCli = (async (args: string[]) => {
      createArgs.push(args);
      return "https://github.com/acme/app/pull/55\n";
    }) as unknown as Cli;

    const created = await createTool.run(
      { repo: "acme/app", title: "feat: test", body: "body", head: "alice/feat/test" },
      { cli: createCli } as unknown as ToolContext,
    );
    assert.deepEqual(created, {
      url: "https://github.com/acme/app/pull/55",
      repo: "acme/app",
      number: 55,
      draft: true,
      watchCommand: "ops github pr-wait acme/app#55",
    });
    assert.ok(createArgs[0]?.includes("--draft"));

    const editTool = findTool("github_pr_edit");
    const editCli = (async (args: string[]) => {
      if (args[0] === "pr" && args[1] === "ready") return "";
      if (args[0] === "pr" && args[1] === "view") {
        return {
          number: 55,
          isDraft: false,
          mergeable: "UNKNOWN",
          mergeStateStatus: "BLOCKED",
          statusCheckRollup: [{ name: "ready-gate", status: "IN_PROGRESS", conclusion: null }],
        };
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const readied = await editTool.run({ repo: "acme/app", number: 55, draft: false }, {
      cli: editCli,
    } as unknown as ToolContext);
    assert.deepEqual(readied, {
      number: 55,
      isDraft: false,
      mergeable: "UNKNOWN",
      mergeStateStatus: "BLOCKED",
      statusCheckRollup: [{ name: "ready-gate", status: "IN_PROGRESS", conclusion: null }],
      pendingChecks: ["ready-gate"],
      watchCommand: "ops github pr-wait acme/app#55",
    });
  });

  it("returns structured pending result with watchCommand when ready-for-review checks are pending in github_pr_merge (RPT-0139)", async () => {
    const mergeTool = findTool("github_pr_merge");

    // Case 1: checks list already includes a pending check right after ready transition.
    const directPendingCli = (async (args: string[]) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "dev",
          headRefName: "alice/feat/ready",
          headRefOid: "1234abcd",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
        };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return JSON.stringify([
          { name: "unit", bucket: "pass" },
          { name: "ready-e2e", bucket: "pending" },
        ]);
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const directPending = await mergeTool.run(
      { repo: "acme/app", number: 77, method: "auto", deleteBranch: true },
      { cli: directPendingCli } as unknown as ToolContext,
    );
    assert.deepEqual(directPending, {
      merged: false,
      pending: true,
      repo: "acme/app",
      number: 77,
      mergeable: "MERGEABLE",
      mergeStateStatus: "BLOCKED",
      reviewDecision: null,
      pendingChecks: ["ready-e2e"],
      watchCommand: "ops github pr-wait acme/app#77",
      message:
        "Checks are still pending on acme/app#77 (ready-e2e). Run `ops github pr-wait acme/app#77` and merge once green.",
    });

    // Case 2: initial pr checks showed 3 draft checks green, gh pr merge hit base branch policy, and re-inspection finds newly queued ready check.
    let checksCallCount = 0;
    const postReadyCli = (async (args: string[]) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "dev",
          headRefName: "alice/feat/ready",
          headRefOid: "1234abcd",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
          mergeable: "UNKNOWN",
          mergeStateStatus: "BLOCKED",
          statusCheckRollup: [{ name: "pr-policy", status: "QUEUED", conclusion: null }],
        };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        checksCallCount += 1;
        return checksCallCount === 1
          ? JSON.stringify([{ name: "draft-lint", bucket: "pass" }])
          : JSON.stringify([
              { name: "draft-lint", bucket: "pass" },
              { name: "pr-policy", bucket: "pending" },
            ]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        throw new Error(
          "gh exited with code 1: X Pull request acme/app#77 is not mergeable: the base branch policy prohibits the merge.",
        );
      }
      if (args[0] === "api") return [];
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const racedPending = await mergeTool.run(
      { repo: "acme/app", number: 77, method: "auto", deleteBranch: true },
      { cli: postReadyCli } as unknown as ToolContext,
    );
    assert.equal((racedPending as { pending?: boolean }).pending, true);
    assert.deepEqual((racedPending as { pendingChecks?: string[] }).pendingChecks, ["pr-policy"]);
    assert.equal(
      (racedPending as { watchCommand?: string }).watchCommand,
      "ops github pr-wait acme/app#77",
    );
  });

  it("surfaces unmet required status checks, review approvals, and unresolved threads when branch policy blocks merge (RPT-0134)", async () => {
    const rollup = classifyStatusRollup([
      { name: "lint", status: "COMPLETED", conclusion: "SUCCESS" },
      { __typename: "StatusContext", context: "cla/check", state: "PENDING" },
      { name: "e2e", status: "COMPLETED", conclusion: "FAILURE" },
    ]);
    assert.deepEqual(rollup, {
      passing: ["lint"],
      pending: ["cla/check"],
      failing: ["e2e"],
    });

    const blockedCli = (async (args: string[]) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "dev",
          headRefName: "alice/feat/policy",
          headRefOid: "dead1234",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "REVIEW_REQUIRED",
          mergeable: "MERGEABLE",
          mergeStateStatus: "BLOCKED",
          statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }],
        };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return JSON.stringify([{ name: "lint", bucket: "pass" }]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        throw new Error(
          "gh exited with code 1: X Pull request acme/app#88 is not mergeable: the base branch policy prohibits the merge.",
        );
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/rules/branches/dev") {
        return [
          {
            type: "required_status_checks",
            parameters: {
              strict_required_status_checks_policy: true,
              required_status_checks: [{ context: "lint" }, { context: "security-scan" }],
            },
          },
          {
            type: "pull_request",
            parameters: {
              required_approving_review_count: 1,
              require_code_owner_review: true,
              required_review_thread_resolution: true,
            },
          },
        ];
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/branches/dev/protection") {
        throw new Error("HTTP 404");
      }
      if (args[0] === "api" && args[1] === "graphql") {
        return {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [{ isResolved: true }, { isResolved: false }],
                },
              },
            },
          },
        };
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const mergeTool = findTool("github_pr_merge");
    await assert.rejects(
      async () =>
        mergeTool.run({ repo: "acme/app", number: 88, method: "auto", deleteBranch: true }, {
          cli: blockedCli,
        } as unknown as ToolContext),
      (err: Error) => {
        assert.match(err.message, /mergeStateStatus=BLOCKED/);
        assert.match(err.message, /reviewDecision=REVIEW_REQUIRED/);
        assert.match(err.message, /requires 1 approving review\(s\), including code owners/);
        assert.match(err.message, /missing required status checks for "dev": security-scan/);
        assert.match(err.message, /1 unresolved review thread\(s\)/);
        return true;
      },
    );

    // Direct helper verification for BEHIND state.
    await assert.rejects(
      () =>
        inspectBranchPolicyBlock(
          (async () => undefined) as unknown as Cli,
          "acme/app",
          99,
          "dev",
          { mergeable: "MERGEABLE", mergeStateStatus: "BEHIND", reviewDecision: "" },
          new Error("base branch policy prohibits the merge"),
        ),
      /head branch is behind "dev"/,
    );
  });

  it("lists repository and environment Actions secret and variable names without exposing values (RPT-0153)", async () => {
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      const path = args[1] ?? "";
      if (path === "repos/acme/app/actions/secrets?per_page=100") {
        return {
          total_count: 1,
          secrets: [
            {
              name: "TAURI_SIGNING_PRIVATE_KEY",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-30T00:00:00Z",
            },
          ],
        };
      }
      if (path === "repos/acme/app/actions/variables?per_page=100") {
        return {
          total_count: 1,
          variables: [
            {
              name: "RELEASE_CHANNEL",
              value: "should-never-be-returned",
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-30T00:00:00Z",
            },
          ],
        };
      }
      if (path === "repos/acme/app/environments/prod%20release/secrets?per_page=50") {
        return {
          total_count: 1,
          secrets: [{ name: "DEPLOY_TOKEN", created_at: "2026-12-10T00:00:00Z" }],
        };
      }
      if (path === "repos/acme/app/environments/prod%20release/variables?per_page=50") {
        return {
          total_count: 1,
          variables: [
            { name: "API_HOST", value: "hidden-value", updated_at: "2026-12-11T00:00:00Z" },
          ],
        };
      }
      if (path === "repos/acme/app/dependabot/secrets?per_page=100") {
        return {
          total_count: 1,
          secrets: [{ name: "NPM_TOKEN" }],
        };
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const invTool = findTool("github_actions_inventory");
    const repoInv = (await invTool.run(
      {
        repo: "acme/app",
        app: "actions",
        includeSecrets: true,
        includeVariables: true,
        limit: 100,
      },
      { cli } as unknown as ToolContext,
    )) as Record<string, unknown>;

    assert.equal(repoInv.totalSecrets, 1);
    assert.equal(repoInv.totalVariables, 1);
    assert.equal(JSON.stringify(repoInv).includes("should-never-be-returned"), false);

    const envInv = (await invTool.run(
      {
        repo: "acme/app",
        environment: "prod release",
        app: "actions",
        includeSecrets: true,
        includeVariables: true,
        limit: 50,
      },
      { cli } as unknown as ToolContext,
    )) as Record<string, unknown>;
    assert.equal(envInv.environment, "prod release");
    assert.equal(JSON.stringify(envInv).includes("hidden-value"), false);

    const depInv = (await invTool.run(
      {
        repo: "acme/app",
        app: "dependabot",
        includeSecrets: true,
        includeVariables: true,
        limit: 100,
      },
      { cli } as unknown as ToolContext,
    )) as Record<string, unknown>;
    assert.equal(depInv.totalSecrets, 1);
    assert.equal("variables" in depInv, false);

    await assert.rejects(
      async () =>
        invTool.run(
          {
            repo: "acme/app",
            environment: "../secrets",
            app: "actions",
            includeSecrets: true,
            includeVariables: true,
            limit: 100,
          },
          { cli } as unknown as ToolContext,
        ),
      /Invalid GitHub environment name/,
    );
    await assert.rejects(
      async () =>
        invTool.run(
          {
            repo: "acme/app",
            environment: "production",
            app: "dependabot",
            includeSecrets: true,
            includeVariables: true,
            limit: 100,
          },
          { cli } as unknown as ToolContext,
        ),
      /Dependabot secrets are repository-scoped/,
    );
    assert.equal(calls.length, 5);
  });

  it("lists repository workflows and reversibly disables/enables a single named workflow (RPT-0154)", async () => {
    const calls: string[][] = [];
    let currentState = "active";
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "api" && args[1] === "repos/acme/app/actions/workflows?per_page=50") {
        return {
          total_count: 2,
          workflows: [
            {
              id: 101,
              name: "CI",
              path: ".github/workflows/ci.yml",
              state: currentState,
              created_at: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-30T00:00:00Z",
              html_url: "https://github.com/acme/app/blob/main/.github/workflows/ci.yml",
            },
            {
              id: 102,
              name: "Release",
              path: ".github/workflows/release.yml",
              state: "active",
            },
          ],
        };
      }
      if (args[0] === "api" && args[1] === "-X" && args[2] === "PUT") {
        if (args[3] === "repos/acme/app/actions/workflows/ci.yml/disable") {
          currentState = "disabled_manually";
          return "";
        }
        if (args[3] === "repos/acme/app/actions/workflows/ci.yml/enable") {
          currentState = "active";
          return "";
        }
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/actions/workflows/ci.yml") {
        return {
          id: 101,
          name: "CI",
          path: ".github/workflows/ci.yml",
          state: currentState,
          updated_at: "2026-12-31T21:00:00Z",
        };
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const listTool = findTool("github_workflow_list");
    const listed = (await listTool.run({ repo: "acme/app", limit: 50 }, {
      cli,
    } as unknown as ToolContext)) as {
      totalCount: number;
      workflows: Array<{ id: number; state: string }>;
    };
    assert.equal(listed.totalCount, 2);
    assert.equal(listed.workflows[0]?.state, "active");

    const setTool = findTool("github_workflow_set_state");
    const disabled = (await setTool.run(
      { repo: "acme/app", workflow: "ci.yml", state: "disable" },
      { cli } as unknown as ToolContext,
    )) as Record<string, unknown>;
    assert.equal(disabled.state, "disabled_manually");
    assert.equal(disabled.action, "disable");

    const enabled = (await setTool.run({ repo: "acme/app", workflow: "ci.yml", state: "enable" }, {
      cli,
    } as unknown as ToolContext)) as Record<string, unknown>;
    assert.equal(enabled.state, "active");
    assert.equal(enabled.action, "enable");

    await assert.rejects(
      async () =>
        setTool.run({ repo: "acme/app", workflow: "../ci.yml", state: "disable" }, {
          cli,
        } as unknown as ToolContext),
      /must not contain "\.\."/,
    );
    assert.equal(calls.length, 5);
  });
});
