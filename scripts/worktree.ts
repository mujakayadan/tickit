#!/usr/bin/env node
// Linked worktrees for concurrent agents on any local git repo (defaulting to CWD repo, or suite root).
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertWorkBranch } from "../plugins/ops-core/hooks/guardrails.ts";
import { REPO_ROOT } from "./lib.ts";

const USAGE = `ops worktree — linked checkouts for concurrent agents

  ops worktree add <user>/<type>/<kebab-name> [--repo <dir>] [--base <ref>]
                                                create under $OPS_WORKTREE_ROOT/<repo>/<user>/<type>/<kebab> (default: <tmpdir>/ops-worktrees)
  ops worktree list [--repo <dir>]              show linked worktrees
  ops worktree remove <user>/<type>/<kebab-name> [--repo <dir>]
                                                remove the linked checkout and delete the local branch when merged into HEAD`;

export { assertWorkBranch };

/** Base directory for linked worktrees: `OPS_WORKTREE_ROOT` if set, otherwise `<tmpdir>/ops-worktrees`. */
export function worktreeBaseDir(worktreeRoot?: string): string {
  const configured = (worktreeRoot ?? process.env.OPS_WORKTREE_ROOT ?? "").trim();
  return configured ? resolve(configured) : join(tmpdir(), "ops-worktrees");
}

/** Linked worktree directory `<base>/<repo>/<user>/<type>/<kebab>` for a work branch. */
export function worktreePath(repoRoot: string, branch: string, worktreeRoot?: string): string {
  assertWorkBranch(branch);
  return join(worktreeBaseDir(worktreeRoot), basename(repoRoot), ...branch.split("/"));
}

function tryGit(args: string[], cwd: string): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
  });
  return {
    ok: r.status === 0,
    stdout: (r.stdout ?? "").trim(),
    stderr: (r.stderr ?? "").trim(),
  };
}

function git(args: string[], cwd: string): string {
  const r = tryGit(args, cwd);
  if (!r.ok) {
    throw new Error(r.stderr || r.stdout || `git ${args.join(" ")} failed`);
  }
  return r.stdout;
}

/** Resolve target git repo root from explicit `--repo`, current working directory, or fallback suite root. */
export function resolveWorktreeRepo(explicitRepo?: string, cwd = process.cwd()): string {
  if (explicitRepo) {
    const abs = resolve(explicitRepo);
    const top = tryGit(["rev-parse", "--show-toplevel"], abs);
    if (!top.ok || !top.stdout) {
      throw new Error(`--repo "${explicitRepo}" is not inside a git repository.`);
    }
    return resolve(top.stdout);
  }
  const fromCwd = tryGit(["rev-parse", "--show-toplevel"], cwd);
  if (fromCwd.ok && fromCwd.stdout) return resolve(fromCwd.stdout);
  return REPO_ROOT;
}

/** Detect integration base ref in priority order: explicit override, origin/dev, origin/main, dev, main, HEAD. */
export function detectBaseRef(repoRoot: string, explicitBase?: string): string {
  if (explicitBase) return explicitBase;
  const hasOrigin = tryGit(["remote", "get-url", "origin"], repoRoot).ok;
  if (hasOrigin) {
    for (const branch of ["dev", "main"]) {
      const fetched = tryGit(["fetch", "origin", branch], repoRoot);
      if (fetched.ok && tryGit(["rev-parse", "--verify", `origin/${branch}`], repoRoot).ok) {
        return `origin/${branch}`;
      }
    }
  }
  for (const ref of ["refs/heads/dev", "refs/heads/main"]) {
    if (tryGit(["rev-parse", "--verify", ref], repoRoot).ok) {
      return ref.replace("refs/heads/", "");
    }
  }
  return "HEAD";
}

function parseWorktreeArgs(args: string[]): {
  cmd: string | undefined;
  branch: string | undefined;
  repo: string | undefined;
  base: string | undefined;
} {
  let repo: string | undefined;
  let base: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--repo" || arg === "-C") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires a directory path.`);
      repo = value;
      i += 1;
    } else if (arg === "--base") {
      const value = args[i + 1];
      if (!value || value.startsWith("-")) throw new Error("--base requires a git ref.");
      base = value;
      i += 1;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}".\n\n${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  return { cmd: positional[0], branch: positional[1], repo, base };
}

function add(branch: string, repoRoot: string, explicitBase?: string): number {
  assertWorkBranch(branch);
  const path = worktreePath(repoRoot, branch);
  const baseRef = detectBaseRef(repoRoot, explicitBase);
  if (explicitBase?.startsWith("origin/")) {
    tryGit(["fetch", "origin", explicitBase.slice("origin/".length)], repoRoot);
  }
  git(["worktree", "add", "-b", branch, path, baseRef], repoRoot);
  console.log(path);
  console.log(`Open this folder and continue on ${branch} (base: ${baseRef}).`);
  return 0;
}

function list(repoRoot: string): number {
  console.log(git(["worktree", "list"], repoRoot));
  return 0;
}

function remove(branch: string, repoRoot: string): number {
  assertWorkBranch(branch);
  const path = resolve(worktreePath(repoRoot, branch));
  git(["worktree", "remove", path], repoRoot);
  const deleted = tryGit(["branch", "-d", branch], repoRoot);
  if (deleted.ok) {
    console.log(`removed ${path} and deleted local branch ${branch}`);
    return 0;
  }
  console.log(`removed ${path}`);
  console.log(
    `local branch ${branch} remains. Delete it with git branch -D only after its squash is on the target branch and the remote branch is gone. Never delete main, dev, qa, or staging.`,
  );
  return 0;
}

export async function worktree(args: string[]): Promise<number> {
  try {
    const { cmd, branch, repo, base } = parseWorktreeArgs(args);
    if (cmd === undefined || cmd === "help" || cmd === "--help") {
      console.error(USAGE);
      return 0;
    }
    const repoRoot = resolveWorktreeRepo(repo);
    switch (cmd) {
      case "add":
        if (!branch) {
          console.error(USAGE);
          return 64;
        }
        return add(branch, repoRoot, base);
      case "list":
        return list(repoRoot);
      case "remove":
        if (!branch) {
          console.error(USAGE);
          return 64;
        }
        return remove(branch, repoRoot);
      default:
        console.error(USAGE);
        return 64;
    }
  } catch (err) {
    console.error((err as Error).message);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  process.exitCode = await worktree(process.argv.slice(2));
}
