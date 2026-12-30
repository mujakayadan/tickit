#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { opsHome } from "../packages/core/config.ts";
import { REPO_ROOT } from "./lib.ts";

export const TEMP_USAGE = `ops temp — safely remove disposable temporary test directories

  ops temp clean <dir> [--dry-run] [--json]
                          remove a named disposable subdirectory strictly inside the OS temp directory
                          (or $OPS_WORKTREE_ROOT); refuses roots, symlinks, active git worktrees, ~/.ops, and CWD`;

function toFsLongPath(absPath: string): string {
  if (process.platform !== "win32") return absPath;
  const resolved = resolve(absPath);
  if (resolved.startsWith("\\\\?\\")) return resolved;
  if (resolved.startsWith("\\\\")) return `\\\\?\\UNC\\${resolved.slice(2)}`;
  return `\\\\?\\${resolved}`;
}

function canonicalizeWithExistingAncestor(p: string): string {
  const abs = resolve(p);
  const missing: string[] = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) return abs;
    missing.unshift(basename(cursor));
    cursor = parent;
  }
  const realBase = realpathSync.native(cursor);
  return missing.length > 0 ? join(realBase, ...missing) : realBase;
}

function normalizePathKey(p: string): string {
  let canonical: string;
  try {
    canonical = canonicalizeWithExistingAncestor(p);
  } catch {
    canonical = resolve(p);
  }
  return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const normCandidate = normalizePathKey(candidate);
  const normParent = normalizePathKey(parent);
  if (normCandidate === normParent) return true;
  const rel = relative(normParent, normCandidate);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function isStrictlyInside(candidate: string, parent: string): boolean {
  const normCandidate = normalizePathKey(candidate);
  const normParent = normalizePathKey(parent);
  if (normCandidate === normParent) return false;
  const rel = relative(normParent, normCandidate);
  return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function registeredGitWorktrees(cwd: string): Set<string> {
  const out = new Set<string>();
  const r = spawnSync("git", ["worktree", "list", "--porcelain"], {
    cwd,
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
  });
  if (r.status !== 0) return out;
  for (const line of (r.stdout ?? "").split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      const p = line.slice("worktree ".length).trim();
      if (p) out.add(normalizePathKey(p));
    }
  }
  return out;
}

export interface CleanTempOptions {
  tempRoots?: readonly string[] | undefined;
  cwd?: string | undefined;
  opsHomeDir?: string | undefined;
  dryRun?: boolean | undefined;
}

export interface CleanTempResult {
  path: string;
  removed: boolean;
  dryRun: boolean;
  reason?: string | undefined;
}

/**
 * Safely deletes a verified disposable subdirectory strictly inside `os.tmpdir()` (or
 * `$OPS_WORKTREE_ROOT`). Refuses roots themselves, `..` traversal, symlinks/junctions, `~/.ops`,
 * the active working directory (or any ancestor of it), and registered Git worktrees.
 */
export function cleanDisposableTempDir(
  targetPath: string,
  options: CleanTempOptions = {},
): CleanTempResult {
  const raw = targetPath.trim();
  if (!raw) {
    throw new Error("Target directory path must not be empty.");
  }
  if (raw.split(/[\\/]/).includes("..")) {
    throw new Error(`Refusing to remove "${targetPath}": path must not contain '..' segments.`);
  }
  if (!isAbsolute(raw)) {
    throw new Error(`Refusing to remove "${targetPath}": pass an absolute path under OS temp.`);
  }

  const absTarget = resolve(raw);
  const configuredWt = process.env.OPS_WORKTREE_ROOT?.trim();
  const allowedRoots = (
    options.tempRoots ?? [tmpdir(), ...(configuredWt ? [resolve(configuredWt)] : [])]
  ).map((r) => resolve(r));

  const cwd = resolve(options.cwd ?? process.cwd());
  const opsDir = resolve(options.opsHomeDir ?? opsHome());
  const dryRun = Boolean(options.dryRun);

  const parentDir = dirname(absTarget);
  if (!existsSync(parentDir)) {
    if (!allowedRoots.some((root) => isStrictlyInside(absTarget, root))) {
      throw new Error(
        `Refusing to remove "${absTarget}": path is not strictly inside an allowed temporary root (${allowedRoots.join(", ")}).`,
      );
    }
    return { path: absTarget, removed: false, dryRun, reason: "already removed" };
  }

  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(absTarget);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      if (!allowedRoots.some((root) => isStrictlyInside(absTarget, root))) {
        throw new Error(
          `Refusing to remove "${absTarget}": path is not strictly inside an allowed temporary root (${allowedRoots.join(", ")}).`,
        );
      }
      return { path: absTarget, removed: false, dryRun, reason: "already removed" };
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to remove "${absTarget}": target is a symbolic link or junction.`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Refusing to remove "${absTarget}": target is not a directory.`);
  }

  // Fail closed if the existing target's canonical path cannot be resolved or escapes allowed roots.
  const realTarget = realpathSync.native(absTarget);
  const realTargetKey = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const strictlyInsideRealRoot = allowedRoots.some((root) => {
    if (!existsSync(root)) return false;
    const realRoot = realpathSync.native(root);
    const realRootKey = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    if (realTargetKey === realRootKey) return false;
    const rel = relative(realRootKey, realTargetKey);
    return Boolean(rel && !rel.startsWith("..") && !isAbsolute(rel));
  });
  if (!strictlyInsideRealRoot) {
    throw new Error(
      `Refusing to remove "${absTarget}": path must be a named subdirectory strictly inside an allowed temporary root (${allowedRoots.join(", ")}).`,
    );
  }

  if (isSameOrInside(cwd, absTarget)) {
    throw new Error(
      `Refusing to remove "${absTarget}": path contains or equals the current working directory "${cwd}".`,
    );
  }
  if (isSameOrInside(opsDir, absTarget) || isSameOrInside(absTarget, opsDir)) {
    throw new Error(`Refusing to remove "${absTarget}": path overlaps ops state directory.`);
  }
  if (isSameOrInside(REPO_ROOT, absTarget)) {
    throw new Error(`Refusing to remove "${absTarget}": path overlaps suite checkout.`);
  }

  if (existsSync(join(absTarget, ".git"))) {
    const active = new Set([...registeredGitWorktrees(cwd), ...registeredGitWorktrees(absTarget)]);
    if (active.has(normalizePathKey(absTarget))) {
      throw new Error(
        `Refusing to remove "${absTarget}": directory is an active git worktree (use \`ops worktree remove <branch>\` instead).`,
      );
    }
  }

  if (dryRun) {
    return { path: absTarget, removed: false, dryRun: true };
  }

  rmSync(toFsLongPath(absTarget), {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: 100,
  });
  return { path: absTarget, removed: true, dryRun: false };
}

export function tempCmd(args: string[]): number {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "help" || sub === "--help" || sub === "-h") {
    console.log(TEMP_USAGE);
    return 0;
  }
  if (sub !== "clean") {
    console.error(`Unknown temp subcommand "${sub}"\n\n${TEMP_USAGE}`);
    return 64;
  }

  let target: string | undefined;
  let dryRun = false;
  let jsonFlag = false;
  for (const arg of rest) {
    if (arg === "--help" || arg === "-h") {
      console.log(TEMP_USAGE);
      return 0;
    }
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--json") {
      jsonFlag = true;
    } else if (!arg.startsWith("-") && !target) {
      target = arg;
    } else {
      console.error(`Unknown argument "${arg}"\n\n${TEMP_USAGE}`);
      return 64;
    }
  }

  if (!target) {
    console.error(`Target directory path required\n\n${TEMP_USAGE}`);
    return 64;
  }

  try {
    const res = cleanDisposableTempDir(target, { dryRun });
    if (jsonFlag) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.dryRun) {
      console.log(`dry-run: would remove ${res.path}`);
    } else if (res.removed) {
      console.log(`removed ${res.path}`);
    } else {
      console.log(`${res.path} (${res.reason ?? "unchanged"})`);
    }
    return 0;
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  process.exitCode = tempCmd(process.argv.slice(2));
}
