# Develop Tickit

[Tickit](../README.md) · [Setup](setup.md) · [Plugins](plugins.md) · [Safety](safety.md) · [CLI and configuration](reference.md) · [Development](development.md)

## GitOps

Every repository follows one branch and release flow:

| Branch | Role | Receives | Merge method |
|---|---|---|---|
| `main` | production | PRs from `dev` (or `qa`/`staging`), Dependabot | merge commit (user approves `github_pr_merge`, or merges it) |
| `dev` | integration | PRs from `<github-user>/<type>/<kebab-name>` branches | squash (agent merges features) |
| `qa`, `staging` | optional (when asked) | promotions | merge commit |

Work branch types are `feat`, `fix`, `chore`, `docs`, `refactor`, `perf`, `test`, `build`, `ci`, `style`, `revert`, and `hotfix`. PR titles follow Conventional Commits, and each PR covers one concern. Concurrent agents isolate work in linked git worktrees: `ops worktree add <user>/<type>/<name>` creates `$OPS_WORKTREE_ROOT/<repo>/<user>/<type>/<kebab>` (or `<tmpdir>/ops-worktrees/...` when unset). After a PR merges, remove the worktree and delete the local work branch. When suite plugins or `scripts/hub.ts` change on `dev`, run `ops serve --restart` and recompile active harness bundles so running processes match `HEAD`.

The flow is enforced in layers:
- **CI:** `pr-policy` checks the target branch, work branch name (user prefix matches PR author), and Conventional Commit title.
- **Local hooks:** `prek` blocks direct commits to environment branches and runs formatting/typecheck on commit and Vitest on push.
- **Guardrails:** `ops-core` denies commits or pushes to environment branches and malformed branch names; `github_pr_merge` refuses red checks, work branches targeting `main`, and squashed promotions.
- **Rulesets:** `github_repo_bootstrap` configures branch protections, required checks, and merge methods.

Releases run via `.github/workflows/release.yml` on `main`: when a promote PR (`dev -> main`) lands, it computes the next `vX.Y.Z` tag and GitHub release from Conventional Commits without reverse commits to `main`. Docker projects also publish `ghcr.io/<owner>/<repo>:X.Y.Z` and `:latest` with provenance (`:dev` and `:sha-<short>` on `dev`).

## Development commands

```sh
pnpm install              # devDependencies (Biome, TypeScript 7, Vitest, prek)
pnpm exec prek install    # install git pre-commit and pre-push hooks
pnpm run sync             # sync packages/core -> plugins/*/lib/core and standards -> review rules
pnpm run format           # Biome format + safe fixes
pnpm run lint             # Biome check
pnpm run typecheck        # strict tsc
pnpm test                 # Vitest
pnpm run evals            # policy + contract evals
pnpm run ci               # Biome ci + tsc + sync checks + validate + Vitest + evals
pnpm run smoke            # live read-only calls against configured accounts
pnpm run evals:agent      # live agent scenarios
pnpm run new-plugin -- cloudflare wrangler "Cloudflare"
pnpm run templates:render # fast Copier template structure checks
pnpm run templates:test   # full Copier render + language toolchain verification
```

See the [architecture](../ARCHITECTURE.md) and [contributor instructions](../AGENTS.md#change-the-suite).

## Codex compile benchmark

The median time to compile Tickit `3bf289d` for Codex with litemcp `c75e858` is **398 ms** on Windows x64, Intel Core i7-14700F, Node.js 26.14.0. Five runs after one warm-up took 408, 391, 398, 381, and 465 ms. Each run starts a fresh Node process and writes the bundle to an empty directory. This measures local compilation only. Installation, sign-in, agent startup, and provider calls are outside the measurement.

Check out the two revisions in adjacent `tickit` and `litemcp` directories. Save this script as a temporary `.mjs` file and run it with Node from the Tickit checkout.

```js
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const samples = [];
for (let i = 0; i < 6; i++) {
  const out = mkdtempSync(join(tmpdir(), "tickit-bench-"));
  try {
    const start = performance.now();
    execFileSync(process.execPath, [
      "../litemcp/src/cli.ts", "compile", ".", "--to", "codex", "--out", out
    ]);
    if (i > 0) samples.push(Math.round(performance.now() - start));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
console.log(samples, samples.toSorted((a, b) => a - b)[2]);
```
