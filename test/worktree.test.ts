import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, it } from "vitest";
import { cleanDisposableTempDir } from "../scripts/temp-clean.ts";
import {
  assertWorkBranch,
  cleanWorktreeLeftovers,
  removeUnregisteredWorktreeDir,
  worktreeBaseDir,
  worktreePath,
} from "../scripts/worktree.ts";

describe("ops worktree paths", () => {
  it("places linked checkouts under the configured worktree root", () => {
    const root = join("C:", "code", "app");
    const wtRoot = join("C:", "temp", "worktrees");
    assert.equal(
      worktreePath(root, "octocat/feat/health-check", wtRoot),
      join(resolve(wtRoot), basename(root), "octocat", "feat", "health-check"),
    );
  });
  it("defaults to <tmpdir>/ops-worktrees outside the projects parent directory", () => {
    const root = join("C:", "code", "app");
    const prev = process.env.OPS_WORKTREE_ROOT;
    delete process.env.OPS_WORKTREE_ROOT;
    try {
      const target = worktreePath(root, "octocat/feat/health-check");
      assert.equal(
        target,
        join(tmpdir(), "ops-worktrees", basename(root), "octocat", "feat", "health-check"),
      );
      assert.ok(!target.startsWith(dirname(root)));
      assert.equal(worktreeBaseDir(), join(tmpdir(), "ops-worktrees"));
    } finally {
      if (prev !== undefined) process.env.OPS_WORKTREE_ROOT = prev;
    }
  });
  it("keeps distinct users from colliding on the same kebab name", () => {
    const root = join("C:", "code", "app");
    const wtRoot = join("C:", "temp", "worktrees");
    assert.notEqual(
      worktreePath(root, "octocat/feat/health-check", wtRoot),
      worktreePath(root, "alice/feat/health-check", wtRoot),
    );
  });
  it("accepts GitOps work branch names and rejects the rest", () => {
    assertWorkBranch("octocat/fix/login-timeout");
    assert.throws(() => assertWorkBranch("dev"), /must be/);
    assert.throws(() => assertWorkBranch("octocat/feature/x"), /must be/);
    assert.throws(() => assertWorkBranch("octocat/feat/Health"), /must be/);
  });

  it("safely cleans unregistered leftover worktree dirs while refusing active worktrees and outside paths (RPT-0055)", () => {
    const base = mkdtempSync(join(tmpdir(), "tickit-wt-clean-"));
    try {
      const repoDir = join(base, "demo-repo");
      const wtRoot = join(base, "ops-worktrees");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], {
        cwd: repoDir,
        stdio: "ignore",
      });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir, stdio: "ignore" });
      writeFileSync(join(repoDir, "README.md"), "# demo\n");
      execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });

      // Create an active registered worktree and an unregistered leftover dir with nested node_modules
      const activeWt = worktreePath(repoDir, "alice/feat/active", wtRoot);
      execFileSync("git", ["worktree", "add", "-b", "alice/feat/active", activeWt, "main"], {
        cwd: repoDir,
        stdio: "ignore",
      });

      const leftoverWt = worktreePath(repoDir, "alice/fix/stale", wtRoot);
      mkdirSync(join(leftoverWt, "node_modules", ".pnpm", "nested-dep"), { recursive: true });
      writeFileSync(
        join(leftoverWt, "node_modules", ".pnpm", "nested-dep", "index.js"),
        "module.exports = {};\n",
      );

      // Refuses outside path and active registered worktree
      assert.throws(() => removeUnregisteredWorktreeDir(repoDir, repoDir, wtRoot), /outside/);
      assert.throws(
        () => removeUnregisteredWorktreeDir(activeWt, repoDir, wtRoot),
        /still registered/,
      );

      // Dry-run lists leftover without deleting
      const dry = cleanWorktreeLeftovers(repoDir, { worktreeRoot: wtRoot, dryRun: true });
      assert.deepEqual(dry, [leftoverWt]);
      assert.equal(existsSync(leftoverWt), true);

      // Clean deletes only unregistered leftover while preserving active worktree
      const cleaned = cleanWorktreeLeftovers(repoDir, { worktreeRoot: wtRoot });
      assert.deepEqual(cleaned, [leftoverWt]);
      assert.equal(existsSync(leftoverWt), false);
      assert.equal(existsSync(activeWt), true);

      execFileSync("git", ["worktree", "remove", "--force", activeWt], {
        cwd: repoDir,
        stdio: "ignore",
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("ops temp clean disposable temporary directory helper (RPT-0128)", () => {
  it("cleans verified disposable temp subdirectories while refusing temp roots, traversal, symlinks, CWD, ~/.ops, and active git worktrees", () => {
    const sandboxRoot = mkdtempSync(join(tmpdir(), "tickit-temp-clean-"));
    try {
      const fakeTempRoot = join(sandboxRoot, "temp-root");
      const outsideDir = join(sandboxRoot, "outside-workspace");
      const fakeOpsHome = join(fakeTempRoot, ".ops");
      const fakeCwd = join(fakeTempRoot, "active-cwd");
      const disposablePgDir = join(fakeTempRoot, "pg-test-instance-42");
      mkdirSync(join(disposablePgDir, "pgdata", "base"), { recursive: true });
      writeFileSync(join(disposablePgDir, "pgdata", "PG_VERSION"), "17\n");
      mkdirSync(outsideDir, { recursive: true });
      mkdirSync(fakeOpsHome, { recursive: true });
      mkdirSync(fakeCwd, { recursive: true });

      const opts = {
        tempRoots: [fakeTempRoot],
        cwd: fakeCwd,
        opsHomeDir: fakeOpsHome,
      };

      // Refuses temp root itself, outside paths, relative paths, '..', CWD, and ~/.ops.
      assert.throws(() => cleanDisposableTempDir(fakeTempRoot, opts), /strictly inside/);
      assert.throws(() => cleanDisposableTempDir(outsideDir, opts), /strictly inside/);
      assert.throws(() => cleanDisposableTempDir("relative/subdir", opts), /absolute path/);
      assert.throws(() => cleanDisposableTempDir(`${disposablePgDir}/../outside`, opts), /\.\./);
      assert.throws(() => cleanDisposableTempDir(fakeCwd, opts), /current working directory/);
      assert.throws(() => cleanDisposableTempDir(fakeOpsHome, opts), /ops state directory/);

      // Refuses symlinks/junctions inside temp root.
      const linkPath = join(fakeTempRoot, "junction-escape");
      try {
        symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
        assert.throws(() => cleanDisposableTempDir(linkPath, opts), /symbolic link or junction/);
      } finally {
        rmSync(linkPath, { recursive: true, force: true });
      }

      // Dry-run preserves directory; real run removes it cleanly; second call is idempotent.
      const dry = cleanDisposableTempDir(disposablePgDir, { ...opts, dryRun: true });
      assert.equal(dry.removed, false);
      assert.equal(dry.dryRun, true);
      assert.equal(existsSync(disposablePgDir), true);

      const cleaned = cleanDisposableTempDir(disposablePgDir, opts);
      assert.equal(cleaned.removed, true);
      assert.equal(existsSync(disposablePgDir), false);

      const again = cleanDisposableTempDir(disposablePgDir, opts);
      assert.equal(again.removed, false);
      assert.equal(again.reason, "already removed");

      // Handles alias/short-path root vs canonicalized root on ENOENT idempotent re-run.
      const canonicalTempRoot = join(sandboxRoot, "temp-root");
      const aliasRoot = join(sandboxRoot, "temp-root-alias");
      try {
        symlinkSync(
          canonicalTempRoot,
          aliasRoot,
          process.platform === "win32" ? "junction" : "dir",
        );
        const viaAlias = cleanDisposableTempDir(join(aliasRoot, "already-gone-subdir"), {
          tempRoots: [canonicalTempRoot],
          cwd: fakeCwd,
          opsHomeDir: fakeOpsHome,
        });
        assert.equal(viaAlias.removed, false);
        assert.equal(viaAlias.reason, "already removed");
      } finally {
        rmSync(aliasRoot, { recursive: true, force: true });
      }
    } finally {
      rmSync(sandboxRoot, { recursive: true, force: true });
    }
  });
});
