#!/usr/bin/env node
// Linked worktrees for concurrent agents on any local git repo (defaulting to CWD repo, or suite root).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertWorkBranch } from "../plugins/ops-core/hooks/guardrails.ts";
import { REPO_ROOT } from "./lib.ts";

const USAGE = `ops worktree — linked checkouts for concurrent agents

  ops worktree add <user>/<type>/<kebab-name> [--repo <dir>] [--base <ref>]
                                                create under $OPS_WORKTREE_ROOT/<repo>/<user>/<type>/<kebab> (default: <tmpdir>/ops-worktrees)
  ops worktree list [--repo <dir>]              show linked worktrees
  ops worktree remove <user>/<type>/<kebab-name> [--repo <dir>]
                                                remove the linked checkout (including Windows long-path leftovers) and delete the local branch when merged into HEAD
  ops worktree clean [--repo <dir>] [--dry-run]
                                                safely remove unregistered leftover worktree directories under $OPS_WORKTREE_ROOT/<repo> (handles Windows long paths)`;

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

function toFsLongPath(absPath: string): string {
  if (process.platform !== "win32") return absPath;
  const resolved = resolve(absPath);
  if (resolved.startsWith("\\\\?\\")) return resolved;
  if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

function normalizePathKey(p: string): string {
  const resolved = resolve(p);
  let canonical = resolved;
  if (existsSync(resolved)) {
    try {
      canonical = realpathSync.native(resolved);
    } catch {
      canonical = resolved;
    }
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isStrictlyInside(candidate: string, parent: string): boolean {
  const rel = relative(normalizePathKey(parent), normalizePathKey(candidate));
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function registeredWorktreePaths(repoRoot: string): Set<string> {
  const out = new Set<string>();
  const r = tryGit(["worktree", "list", "--porcelain"], repoRoot);
  if (!r.ok) return out;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const p = line.slice("worktree ".length).trim();
      if (p) out.add(normalizePathKey(p));
    }
  }
  return out;
}

/**
 * Safely remove an unregistered leftover worktree directory strictly inside `worktreeBaseDir`
 * (using extended-length `\\?\` paths on Windows to clear deep `node_modules` leftovers).
 */
export function removeUnregisteredWorktreeDir(
  targetPath: string,
  repoRoot: string,
  worktreeRoot?: string,
  dryRun = false,
): { removed: boolean; reason?: string } {
  const base = worktreeBaseDir(worktreeRoot);
  const absTarget = resolve(targetPath);
  if (!isStrictlyInside(absTarget, base)) {
    throw new Error(`Refusing to remove "${absTarget}": path is outside worktree root "${base}".`);
  }
  if (normalizePathKey(absTarget) === normalizePathKey(repoRoot)) {
    throw new Error(`Refusing to remove primary repository root "${absTarget}".`);
  }
  if (!existsSync(absTarget)) {
    return { removed: false, reason: "already removed" };
  }
  const active = registeredWorktreePaths(repoRoot);
  if (active.has(normalizePathKey(absTarget))) {
    throw new Error(
      `Refusing to remove "${absTarget}": directory is still registered as an active git worktree.`,
    );
  }
  if (!dryRun) {
    rmSync(toFsLongPath(absTarget), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
  return { removed: true };
}

function pruneEmptyParentDirs(startDir: string, stopAt: string): void {
  let current = resolve(startDir);
  const boundary = resolve(stopAt);
  while (isStrictlyInside(current, boundary) && existsSync(current)) {
    if (readdirSync(current).length > 0) break;
    rmSync(toFsLongPath(current), { recursive: true, force: true });
    const next = resolve(current, "..");
    if (next === current) break;
    current = next;
  }
}

/** Scan `<worktreeBaseDir>/<repo>` for unregistered leftover directories and safely remove them. */
export function cleanWorktreeLeftovers(
  repoRoot: string,
  options: { worktreeRoot?: string; dryRun?: boolean } = {},
): string[] {
  const base = worktreeBaseDir(options.worktreeRoot);
  const repoDir = join(base, basename(repoRoot));
  if (!existsSync(repoDir)) return [];
  tryGit(["worktree", "prune"], repoRoot);
  const active = registeredWorktreePaths(repoRoot);
  const removed: string[] = [];

  const isAncestorOfActive = (dir: string): boolean => {
    const key = normalizePathKey(dir);
    for (const activePath of active) {
      if (activePath === key || isStrictlyInside(activePath, dir)) return true;
    }
    return false;
  };

  const walk = (dir: string, depth: number): void => {
    if (!existsSync(dir)) return;
    if (active.has(normalizePathKey(dir))) return;
    const entries = readdirSync(dir, { withFileTypes: true });
    const hasFiles = entries.some((e) => !e.isDirectory());
    const subdirs = entries.filter((e) => e.isDirectory());
    // Worktrees live at `<repo>/<user>/<type>/<kebab>` (depth 3); stop early only if this dir itself holds files.
    if (depth >= 3 || (depth > 0 && (hasFiles || subdirs.length === 0))) {
      if (!isAncestorOfActive(dir)) {
        const res = removeUnregisteredWorktreeDir(
          dir,
          repoRoot,
          options.worktreeRoot,
          options.dryRun,
        );
        if (res.removed) removed.push(dir);
      }
      return;
    }
    for (const entry of subdirs) {
      walk(join(dir, entry.name), depth + 1);
    }
  };

  walk(repoDir, 0);
  if (!options.dryRun) {
    for (const dir of removed) {
      pruneEmptyParentDirs(resolve(dir, ".."), base);
    }
  }
  return removed;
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
  dryRun: boolean;
} {
  let repo: string | undefined;
  let base: string | undefined;
  let dryRun = false;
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
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}".\n\n${USAGE}`);
    } else {
      positional.push(arg);
    }
  }
  return { cmd: positional[0], branch: positional[1], repo, base, dryRun };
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
  const rmRes = tryGit(["worktree", "remove", path], repoRoot);
  tryGit(["worktree", "prune"], repoRoot);
  if (!rmRes.ok) {
    const stillActive = registeredWorktreePaths(repoRoot).has(normalizePathKey(path));
    if (stillActive) {
      throw new Error(rmRes.stderr || rmRes.stdout || `git worktree remove ${path} failed`);
    }
  }
  if (existsSync(path)) {
    removeUnregisteredWorktreeDir(path, repoRoot);
    pruneEmptyParentDirs(resolve(path, ".."), worktreeBaseDir());
  }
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
    const { cmd, branch, repo, base, dryRun } = parseWorktreeArgs(args);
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
      case "clean": {
        const cleaned = cleanWorktreeLeftovers(repoRoot, { dryRun });
        if (cleaned.length === 0) {
          console.log("no unregistered worktree leftovers found");
        } else {
          for (const dir of cleaned) {
            console.log(`${dryRun ? "would remove" : "removed"} ${dir}`);
          }
        }
        return 0;
      }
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
