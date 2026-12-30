/**
 * Cross-cutting shell guardrails applied to every agent shell command.
 * `deny` = irreversible data loss or disabling safety controls; `ask` = risky but often legitimate.
 * Rules are matched against the whole command with whitespace collapsed and newlines turned into `;`.
 */

import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import type { CanonicalHookInput, Decision, ShellRule } from "../lib/core/types.ts";

const PROTECTED_BRANCHES = "(?:main|master|dev|qa|staging|production|prod|release|develop|trunk)";
// GitOps environment branches: changed only through pull requests.
const ENV_BRANCHES = "(?:main|master|dev|qa|staging|production|prod)";
export const BRANCH_TYPES = [
  "feat",
  "fix",
  "chore",
  "docs",
  "refactor",
  "perf",
  "test",
  "build",
  "ci",
  "style",
  "revert",
  "hotfix",
] as const;

// `git` plus global options such as `-C dir` or `--no-pager`, before the subcommand.
const GIT_ARG = String.raw`(?:"[^"]+"|'[^']+'|\S+)`;
const GIT = String.raw`\bgit(?:\.exe)?(?:\s+(?:-C|-c)\s+${GIT_ARG}|\s+--(?:git-dir|work-tree|no-pager|bare)(?:=${GIT_ARG})?)*\s+`;

// Start of a command: beginning, after a separator/block, after a nested shell flag (`bash -c "..."`, `pwsh -Command "..."`), or after sudo/env.
const NESTED_SHELL_QUOTE = String.raw`(?:(?:^|\s)(?:-[a-zA-Z]*c|-(?:Command|EncodedCommand)|--(?:command|eval)|-e)\s+["']\s*|(?:^|\s)\/[ck]\s+["']?\s*|\b(?:ssh|su|wsl)\b[^;&|{}]*\s["']\s*)`;
const CMD = String.raw`(?:^|[;&|({\x60]\s*|${NESTED_SHELL_QUOTE}|\b(?:sudo|doas|exec|env|nohup|xargs)\s+(?:\S+=\S+\s+)*)`;

// Deletion targets that wipe a whole tree: roots, home, OS temp roots, cwd, parent traversal, glob-all, or .git.
const PATH_DOTDOT = String.raw`[^\s;&|{}'"]*(?:^|[\\/])\.\.(?:[\\/][^\s;&|{}'"]*)?`;
const UNIX_TEMP_ROOT = String.raw`(?:\/tmp|(?:\$TMPDIR|\$\{TMPDIR\}))(?:\/\*?)?`;
const PS_GET_TEMP_PATH = String.raw`(?:\(\s*)?\[(?:System\.)?IO\.Path\]::GetTempPath\s*\(\s*\)(?:\s*\))?(?:\.TrimEnd\([^)]*\))?`;
const PS_CMDLET_TEMP_ROOT = String.raw`\(\s*(?:Get-Item|gi|Resolve-Path|rvpa)\b[^)]*(?:\$env:(?:TEMP|TMP|TMPDIR)|\$\{env:(?:TEMP|TMP|TMPDIR)\}|\[(?:System\.)?IO\.Path\]::GetTempPath\s*\(\s*\))[^)]*\)\.(?:FullName|Path)(?:\.TrimEnd\([^)]*\))?`;
const WIN_TEMP_ROOT = String.raw`(?:(?:(?:\$env:(?:TEMP|TMP|TMPDIR)|\$\{env:(?:TEMP|TMP|TMPDIR)\}|%(?:TEMP|TMP|TMPDIR)%|\$\((?:${PS_GET_TEMP_PATH}|${PS_CMDLET_TEMP_ROOT})\))|(?:[A-Za-z]:[\\/]+Users[\\/]+[^\\/'"\s;&|{}]+|\$env:USERPROFILE|\$HOME|~)[\\/]+AppData[\\/]+Local[\\/]+Temp|(?:\$env:LOCALAPPDATA|%LOCALAPPDATA%)[\\/]+Temp)(?:[\\/]\*?|\*)?|${PS_GET_TEMP_PATH}|${PS_CMDLET_TEMP_ROOT})`;
const UNIX_TARGET = String.raw`['"]?(?:\/\*?|~\/?\*?|\$(?:HOME|\{HOME\})\/?\*?|\.\/?\*?|\.\.\/?\*?|\*|\.git\/?|${UNIX_TEMP_ROOT}|${PATH_DOTDOT}|\/(?:etc|usr|bin|sbin|lib|boot|var|home|root|opt|Users|System|Applications)\/?)['"]?`;
const WIN_TARGET = String.raw`['"]?(?:[A-Za-z]:\\?\*?|~[\\/]?~?\*?|~[\\/]\*|\$(?:HOME|\{HOME\})(?:[\\/]\*?)?|\$env:USERPROFILE(?:[\\/]\*?)?|\$env:SystemRoot(?:[\\/]\*?)?|\.[\\/]?\*?|\.\.[\\/]?|\*|\.git[\\/]?|${WIN_TEMP_ROOT}|${PATH_DOTDOT}|[A-Za-z]:\\Users\\[^\\/'"\s;&|{}]+\\?\*?|[A-Za-z]:\\(?:Windows|Users|Program Files(?: \(x86\))?)\\?\*?)['"]?`;
const END = String.raw`(?=\s|$|;|&|\|)`;
const END_BLOCK = String.raw`(?=\s|$|[;&|{})])`;
const A_RM = String.raw`(?:(?!\s#)[^;&|{}])*`;
const PAREN_GROUP = String.raw`\((?:[^();&|{}]|\((?:[^();&|{}]|\([^();&|{}]*\))*\))*\)`;
const A_RM_OUTER = String.raw`(?:(?!\s#)(?:${PAREN_GROUP}|[^;&|{}()]))*`;

const re = (source: string, flags = "i"): RegExp => new RegExp(source, flags);

// Arguments of the same command (stops at shell separators).
const A = "[^;&|]*";

export const GIT_RULES: ShellRule[] = [
  {
    id: "git-reset-hard",
    decision: "deny",
    re: re(`${GIT}reset\\b${A}\\s--hard\\b`, ""),
    reason:
      "`git reset --hard` discards uncommitted work. Use `git stash` or a new branch, or ask the user to run it.",
  },
  {
    id: "git-clean-force",
    decision: "deny",
    re: re(
      `${GIT}clean\\b(?=${A}\\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)${END})(?!${A}\\s(?:-[a-zA-Z]*n[a-zA-Z]*|--dry-run)${END})`,
      "",
    ),
    reason:
      "`git clean -f` permanently deletes untracked files. Run `git clean -n` and show the user the list.",
  },
  {
    id: "git-discard-changes",
    decision: "deny",
    re: re(
      `${GIT}(?:checkout\\b(?=${A}(?:\\s--(?:\\s|$)|\\s(?:-f|--force)${END}|\\s\\.${END}))|switch\\b${A}\\s(?:-f|--force|--discard-changes)${END}|restore\\b(?!${A}\\s--staged\\b)|restore\\b${A}\\s--worktree\\b)`,
      "",
    ),
    reason: "This discards uncommitted changes in the working tree. Stash them or ask the user.",
  },
  {
    id: "git-stash-destroy",
    decision: "deny",
    re: re(`${GIT}stash\\s+(?:drop|clear)\\b`, ""),
    reason: "Dropping stashes loses work that is not committed anywhere.",
  },
  {
    id: "git-history-destroy",
    decision: "deny",
    re: re(
      `${GIT}(?:reflog\\s+(?:expire|delete)\\b|gc\\b${A}--prune=(?:now|all)\\b|prune\\b|filter-branch\\b|filter-repo\\b|update-ref\\s+-d\\b)`,
      "",
    ),
    reason:
      "This destroys the reflog or rewrites history, removing the ability to recover commits.",
  },
  {
    id: "git-push-mirror",
    decision: "deny",
    re: re(`${GIT}push\\b${A}\\s--mirror\\b`, ""),
    reason: "`git push --mirror` overwrites and deletes every remote ref.",
  },
  {
    id: "git-force-push-protected",
    decision: "deny",
    re: re(
      `${GIT}push\\b(?=${A}(?:\\s(?:--force\\S*|-f)${END}|\\s\\+\\S+))(?=${A}[\\s:+/]${PROTECTED_BRANCHES}${END})`,
      "i",
    ),
    reason: "Force-pushing to a protected branch is not allowed.",
  },
  {
    id: "git-delete-protected-branch",
    decision: "deny",
    re: re(
      `${GIT}(?:push\\b(?=${A}\\s(?:--delete|-d)\\b)(?=${A}\\s${PROTECTED_BRANCHES}${END})|push\\b${A}\\s:${PROTECTED_BRANCHES}${END}|branch\\b${A}\\s(?:-D|-d|--delete)\\s+(?:[^\\s;&|]+\\s+)*${PROTECTED_BRANCHES}${END})`,
      "i",
    ),
    reason: "Deleting a protected branch is not allowed.",
  },
  {
    id: "git-force-push",
    decision: "ask",
    re: re(`${GIT}push\\b${A}\\s(?:--force|-f)${END}`, ""),
    reason: "Force push rewrites remote history (prefer --force-with-lease).",
  },
  {
    id: "git-push-delete",
    decision: "ask",
    re: re(`${GIT}push\\b(?:${A}\\s(?:--delete|-d)\\b|${A}\\s:\\S+)`, ""),
    reason: "Deleting a remote branch or tag.",
  },
  {
    id: "git-branch-force-delete",
    decision: "ask",
    re: re(`${GIT}branch\\b${A}\\s(?:-D\\b|--delete\\s+--force\\b|--force\\s+--delete\\b)`, ""),
    reason: "Force-deleting a branch can lose unmerged commits.",
  },
  {
    id: "git-lfs-migrate",
    decision: "ask",
    re: re(`${GIT}lfs\\s+migrate\\s+(?:import|export)\\b(?!${A}\\s--no-rewrite\\b)`, ""),
    reason:
      "`git lfs migrate` rewrites every commit it touches; collaborators must re-clone and it needs a force push.",
  },
  {
    id: "git-hooks-bypass",
    decision: "ask",
    re: re(
      `${GIT}(?:(?:commit|push|merge|rebase|am|cherry-pick|revert)\\b${A}\\s--no-verify\\b|config\\b${A}\\bcore\\.hooksPath\\b)`,
      "",
    ),
    reason: "This bypasses the repository's git hooks (lint, tests, secret scans).",
  },
];

/** Env vars that pin git to another repository; with an explicit cwd they must not win. */
const GIT_REPO_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_INDEX_FILE",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
]);

/** Copy of `base` without repo-pinning GIT_* vars, so an explicit cwd selects the repository. */
export function withoutGitRepoEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of GIT_REPO_ENV) delete env[k];
  return env;
}

/** Branch checked out where the command runs; undefined outside a repo, on an unborn or detached HEAD. */
export function currentBranch(cwd: string | undefined): string | undefined {
  const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: cwd || undefined,
    env: cwd ? withoutGitRepoEnv() : undefined,
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
  });
  const branch = r.status === 0 ? r.stdout.trim() : "";
  return branch && branch !== "HEAD" ? branch : undefined;
}

const ENV_BRANCH_RE = new RegExp(`^${ENV_BRANCHES}$`, "i");
const DYNAMIC_REF_RE = /[$%`]|\$\(/;

function unquoteArg(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      if (current.trim()) segments.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      if (current.trim()) segments.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeArgs(segment: string): string[] {
  const tokens: string[] = [];
  const reTok = /"[^"]*"|'[^']*'|\S+/g;
  let match: RegExpExecArray | null = reTok.exec(segment);
  while (match) {
    tokens.push(match[0]);
    match = reTok.exec(segment);
  }
  return tokens;
}

function lookupEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = env[name];
  if (direct?.trim()) return direct;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && value?.trim()) return value;
  }
  return undefined;
}

const TEMP_ENV_VARS = new Set(["TEMP", "TMP", "TMPDIR"]);
const HOME_ENV_VARS = new Set(["HOME", "USERPROFILE"]);

function lookupPathEnv(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const direct = lookupEnv(name, env);
  if (direct) return direct;
  const upper = name.toUpperCase();
  if (TEMP_ENV_VARS.has(upper)) return tmpdir();
  if (HOME_ENV_VARS.has(upper)) return homedir();
  return undefined;
}

function lookupLocalVar(name: string, localVars?: ReadonlyMap<string, string>): string | undefined {
  if (!localVars) return undefined;
  const directLocal = localVars.get(name);
  if (directLocal?.trim()) return directLocal;
  const upper = name.toUpperCase();
  for (const [key, value] of localVars) {
    if (key.toUpperCase() === upper && value.trim()) return value;
  }
  return undefined;
}

type LocalPathVars = ReadonlyMap<string, string | null>;

function lookupLocalPathVar(
  name: string,
  localVars?: LocalPathVars,
): { shadowed: true; value: string | undefined } | { shadowed: false } {
  if (!localVars) return { shadowed: false };
  if (localVars.has(name)) {
    const direct = localVars.get(name);
    return { shadowed: true, value: direct?.trim() || undefined };
  }
  const upper = name.toUpperCase();
  for (const [key, value] of localVars) {
    if (key.toUpperCase() === upper) {
      return { shadowed: true, value: value?.trim() || undefined };
    }
  }
  return { shadowed: false };
}

/** Expand only same-command literal variables (`$var`, `${var}`); never reads process.env or `~`. */
function expandLocalBranchVar(
  raw: string,
  localVars: ReadonlyMap<string, string>,
): string | undefined {
  if (/`|\$\(/.test(raw)) return undefined;
  let missing = false;
  const subLocal = (_match: string, name: string): string => {
    const value = lookupLocalVar(name, localVars);
    if (!value) {
      missing = true;
      return "";
    }
    return value;
  };
  const expanded = raw
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, subLocal)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, subLocal);
  if (missing || /[$%]/.test(expanded)) return undefined;
  return expanded;
}

function trackLocalBranchVarAssignment(segment: string, localVars: Map<string, string>): boolean {
  const psMatch = segment.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
  const shMatch = psMatch
    ? null
    : segment.match(/^(?:(?:export|local|readonly)\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
  const match = psMatch ?? shMatch;
  if (!match?.[1] || match[2] === undefined) return false;
  const name = match[1];
  const rawVal = match[2].trim();
  const isSingleQuoted =
    rawVal.startsWith("'") && rawVal.endsWith("'") && !rawVal.slice(1, -1).includes("'");
  const isDoubleQuoted =
    rawVal.startsWith('"') && rawVal.endsWith('"') && !rawVal.slice(1, -1).includes('"');
  const isBareToken = /^\S+$/.test(rawVal);

  let resolved: string | undefined;
  if (isSingleQuoted) {
    resolved = rawVal.slice(1, -1).trim() || undefined;
  } else if (isDoubleQuoted || isBareToken) {
    const inner = isDoubleQuoted ? rawVal.slice(1, -1) : rawVal;
    resolved = expandLocalBranchVar(inner, localVars)?.trim() || undefined;
  }

  for (const existing of [...localVars.keys()]) {
    if (existing.toUpperCase() === name.toUpperCase()) localVars.delete(existing);
  }
  if (resolved) localVars.set(name, resolved);
  return true;
}

interface Span {
  text: string;
  start: number;
  end: number;
}

function splitShellSegmentSpans(command: string): Span[] {
  const spans: Span[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  const push = (end: number): void => {
    const raw = command.slice(start, end);
    const trimmed = raw.trim();
    if (!trimmed) return;
    const lead = raw.length - raw.trimStart().length;
    spans.push({ text: trimmed, start: start + lead, end: start + lead + trimmed.length });
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (quote) {
      if (ch === quote && command[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      push(i);
      i += 1;
      start = i + 1;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "\n") {
      push(i);
      start = i + 1;
    }
  }
  push(command.length);
  return spans;
}

function tokenizeArgSpans(segment: string, baseOffset: number): Span[] {
  const spans: Span[] = [];
  const reTok = /"[^"]*"|'[^']*'|\S+/g;
  let match: RegExpExecArray | null = reTok.exec(segment);
  while (match) {
    spans.push({
      text: match[0],
      start: baseOffset + match.index,
      end: baseOffset + match.index + match[0].length,
    });
    match = reTok.exec(segment);
  }
  return spans;
}

function findGitBranchCreateArgSpan(tokens: readonly Span[]): Span | undefined {
  const gitIdx = tokens.findIndex((t) => /^git(?:\.exe)?$/i.test(t.text));
  if (gitIdx === -1) return undefined;
  let i = gitIdx + 1;
  while (i < tokens.length) {
    const tok = tokens[i]?.text ?? "";
    if (!tok.startsWith("-")) break;
    if (tok === "-C" || tok === "-c" || tok === "--git-dir" || tok === "--work-tree") {
      i += 2;
      continue;
    }
    i += 1;
  }
  const sub = tokens[i]?.text;
  if (!sub) return undefined;

  if (sub === "checkout" || sub === "switch") {
    for (let j = i + 1; j < tokens.length; j += 1) {
      const tok = tokens[j]?.text ?? "";
      if (
        (sub === "checkout" && (tok === "-b" || tok === "-B")) ||
        (sub === "switch" &&
          (tok === "-c" || tok === "-C" || tok === "--create" || tok === "--force-create"))
      ) {
        return tokens[j + 1];
      }
    }
    return undefined;
  }

  if (sub === "worktree" && tokens[i + 1]?.text === "add") {
    for (let j = i + 2; j < tokens.length; j += 1) {
      const tok = tokens[j]?.text ?? "";
      if (tok === "-b" || tok === "-B") {
        return tokens[j + 1];
      }
    }
    return undefined;
  }

  if (sub === "branch") {
    const target = tokens[i + 1];
    if (target && !target.text.startsWith("-")) return target;
  }
  return undefined;
}

/**
 * Resolve same-command literal variable assignments referenced in git branch-creation arguments
 * (e.g. `$branch = 'user/feat/x'; git worktree add -B $branch ...`). Unresolvable variables are
 * left intact so `git-branch-name-unresolved` reports a clear error.
 */
function resolveGitBranchVars(normalized: string): string {
  const localVars = new Map<string, string>();
  const replacements: Array<{ start: number; end: number; value: string }> = [];

  for (const seg of splitShellSegmentSpans(normalized)) {
    const leadMatch = seg.text.match(/^(?:try|finally)\s*\{\s*/i);
    const leadLen = leadMatch ? leadMatch[0].length : 0;
    const stripped = seg.text.slice(leadLen).replace(/\}$/, "").trim();
    if (!stripped) continue;

    if (trackLocalBranchVarAssignment(stripped, localVars)) {
      continue;
    }

    const strippedOffset =
      seg.start +
      leadLen +
      (seg.text.slice(leadLen).length - seg.text.slice(leadLen).trimStart().length);
    const branchSpan = findGitBranchCreateArgSpan(tokenizeArgSpans(stripped, strippedOffset));
    if (!branchSpan) continue;

    const raw = branchSpan.text;
    const isSingleQuoted = raw.startsWith("'") && raw.endsWith("'");
    if (isSingleQuoted) continue;
    const isDoubleQuoted = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2;
    const inner = isDoubleQuoted ? raw.slice(1, -1) : raw;
    if (!inner.includes("$")) continue;

    const resolved = expandLocalBranchVar(inner, localVars);
    if (!resolved) continue;

    const safe = /["';&|\s]/.test(resolved) ? "__invalid_branch__" : resolved;
    replacements.push({ start: branchSpan.start, end: branchSpan.end, value: `"${safe}"` });
  }

  if (replacements.length === 0) return normalized;
  let out = normalized;
  for (let i = replacements.length - 1; i >= 0; i -= 1) {
    const rep = replacements[i];
    if (!rep) continue;
    out = `${out.slice(0, rep.start)}${rep.value}${out.slice(rep.end)}`;
  }
  return out;
}

const DOTDOT_SENTINEL = "__ops_dotdot__";

function hasDotDotSegment(raw: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw);
}

function osTempRoot(): string {
  return lookupPathEnv("TEMP") ?? lookupPathEnv("TMP") ?? lookupPathEnv("TMPDIR") ?? tmpdir();
}

function expandKnownPathVars(raw: string, localVars?: LocalPathVars): string | undefined {
  if (/`|\$\(/.test(raw)) return undefined;
  let missing = false;
  let dotdot = false;
  const subEnv = (_match: string, name: string): string => {
    const value = lookupPathEnv(name);
    if (!value) {
      missing = true;
      return "";
    }
    return value;
  };
  const subAny = (_match: string, name: string): string => {
    const local = lookupLocalPathVar(name, localVars);
    const value = local.shadowed ? local.value : lookupPathEnv(name);
    if (!value) {
      missing = true;
      return "";
    }
    if (value === DOTDOT_SENTINEL) dotdot = true;
    return value;
  };
  const subLocalProp = (_match: string, name: string): string => {
    const local = lookupLocalPathVar(name, localVars);
    const value = local.shadowed ? local.value : undefined;
    if (!value) {
      missing = true;
      return "";
    }
    if (value === DOTDOT_SENTINEL) dotdot = true;
    return value;
  };
  const expanded = raw
    .replace(/^~(?=$|[\\/])/, () => homedir())
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gi, subEnv)
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, subEnv)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}\.(?:FullName|Path)\b/gi, subLocalProp)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)\.(?:FullName|Path)\b/gi, subLocalProp)
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, subAny)
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, subAny)
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, subEnv);
  if (missing || /[$%]/.test(expanded)) return undefined;
  if (dotdot || hasDotDotSegment(expanded)) return DOTDOT_SENTINEL;
  return expanded;
}

function stripBalancedOuterParens(raw: string): string {
  let cur = raw.trim();
  while (cur.startsWith("(") && cur.endsWith(")")) {
    let depth = 0;
    let quote: '"' | "'" | null = null;
    let wrapsAll = true;
    for (let i = 0; i < cur.length; i += 1) {
      const ch = cur[i] ?? "";
      if (quote) {
        if (ch === quote && cur[i - 1] !== "\\") quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0 && i < cur.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    cur = cur.slice(1, -1).trim();
  }
  return cur;
}

function tokenizePowerShellArgs(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";
    if (quote) {
      current += ch;
      if (ch === quote && segment[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (parenDepth === 0 && /\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function splitTopLevelDelimited(raw: string, delimiter: "," | "+"): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    if (quote) {
      current += ch;
      if (ch === quote && raw[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (parenDepth === 0 && ch === delimiter) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim() || parts.length > 0) parts.push(current.trim());
  return parts;
}

const SAFE_DYNAMIC_ID_EXPR_RE =
  /^(?:\[(?:System\.)?Guid\]::NewGuid\s*\(\s*\)(?:\.ToString\s*\([^)]*\))?|\(\s*New-Guid\s*\)(?:\.Guid|\.ToString\s*\([^)]*\))?|New-Guid\b.*|\[(?:System\.)?IO\.Path\]::GetRandomFileName\s*\(\s*\)|Get-Random\b.*|\$PID)$/i;

function isSafeLiteralAffix(raw: string): boolean {
  const clean = unquoteArg(raw.trim());
  return (
    clean.length > 0 &&
    ((raw.trim().startsWith("'") && raw.trim().endsWith("'")) ||
      (raw.trim().startsWith('"') && raw.trim().endsWith('"'))) &&
    /[A-Za-z0-9_-]/.test(clean) &&
    !/[\\/*$%`]|\.\./.test(clean)
  );
}

function joinResolvedPath(parentPath: string, children: readonly string[]): string | undefined {
  if (parentPath === DOTDOT_SENTINEL) return DOTDOT_SENTINEL;
  let cur = parentPath;
  for (const rawChild of children) {
    const child = rawChild.trim();
    if (child === DOTDOT_SENTINEL || hasDotDotSegment(child)) return DOTDOT_SENTINEL;
    if (!child || child === ".") continue;
    if (child === "*" || /[\\/]+\*$/.test(child)) {
      const prefix = child === "*" ? "" : child.replace(/[\\/]+\*$/, "");
      const base = prefix ? resolve(cur, prefix) : cur;
      cur = `${base.replace(/[\\/]+$/, "")}${sep}*`;
      continue;
    }
    cur = resolve(cur, child);
  }
  return cur;
}

function isResolvableSubExpr(subExpr: string): boolean {
  const inner = stripBalancedOuterParens(subExpr);
  return (
    inner.startsWith("$") ||
    /^\[(?:System\.)?IO\.Path\]::(?:GetTempPath|Combine)\s*\(/i.test(inner) ||
    /^(?:Join-Path|Get-Item|gi|Resolve-Path|rvpa|New-Item|ni)(?:\s|$)/i.test(inner)
  );
}

function expandDoubleQuotedPathExpr(
  inner: string,
  localVars: LocalPathVars | undefined,
  depth: number,
): string | undefined {
  let out = "";
  let i = 0;
  while (i < inner.length) {
    if (inner[i] === "$" && inner[i + 1] === "(") {
      let parenDepth = 1;
      let quote: '"' | "'" | null = null;
      let j = i + 2;
      while (j < inner.length && parenDepth > 0) {
        const ch = inner[j] ?? "";
        if (quote) {
          if (ch === quote && inner[j - 1] !== "\\") quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "(") {
          parenDepth += 1;
        } else if (ch === ")") {
          parenDepth -= 1;
        }
        j += 1;
      }
      if (parenDepth !== 0) return undefined;
      const subExpr = inner.slice(i + 2, j - 1).trim();
      const subResolved = isResolvableSubExpr(subExpr)
        ? resolvePathExpr(subExpr, localVars, depth + 1)
        : undefined;
      if (subResolved === DOTDOT_SENTINEL) return DOTDOT_SENTINEL;
      if (subResolved) {
        const isRawGetTempPath = /^\[(?:System\.)?IO\.Path\]::GetTempPath\s*\(\s*\)$/i.test(
          stripBalancedOuterParens(subExpr),
        );
        out +=
          isRawGetTempPath && !subResolved.endsWith(sep) ? `${subResolved}${sep}` : subResolved;
      } else if (
        SAFE_DYNAMIC_ID_EXPR_RE.test(stripBalancedOuterParens(subExpr)) &&
        /[\\/][A-Za-z0-9_.-]*$/.test(out)
      ) {
        out += "__ops_temp_id__";
      } else {
        return undefined;
      }
      i = j;
      continue;
    }
    out += inner[i];
    i += 1;
  }
  return expandKnownPathVars(out, localVars);
}

function resolveChildSegmentExpr(
  raw: string,
  localVars: LocalPathVars | undefined,
  depth: number,
): string | undefined {
  const expr = stripBalancedOuterParens(raw);
  if (!expr) return undefined;

  if (expr.startsWith("'") && expr.endsWith("'") && !expr.slice(1, -1).includes("'")) {
    const inner = expr.slice(1, -1).trim();
    if (hasDotDotSegment(inner)) return DOTDOT_SENTINEL;
    return inner;
  }

  const direct = resolvePathExpr(expr, localVars, depth + 1);
  if (direct !== undefined) return direct;

  if (SAFE_DYNAMIC_ID_EXPR_RE.test(expr)) return "__ops_temp_id__";

  const plusParts = splitTopLevelDelimited(expr, "+");
  if (plusParts.length >= 2) {
    const hasSafeAffix = plusParts.some((p) => isSafeLiteralAffix(p));
    const hasUnsafe = plusParts.some((p) => /\.\.|[\\/*]/.test(unquoteArg(p)));
    if (hasSafeAffix && !hasUnsafe) return "__ops_temp_id__";
  }

  const fmtMatch = expr.match(/^(['"][^'"]+['"])\s+-f\s+.+$/i);
  if (fmtMatch?.[1]) {
    const tpl = unquoteArg(fmtMatch[1]);
    if (/^[A-Za-z0-9_-]+/.test(tpl) && !/\.\.|[\\/*]/.test(tpl)) return "__ops_temp_id__";
  }

  if (expr.startsWith('"') && expr.endsWith('"') && !expr.slice(1, -1).includes('"')) {
    const inner = expr.slice(1, -1);
    if (/^[A-Za-z0-9_]+-[A-Za-z0-9_$-()*[\]:.]+$/.test(inner) && !/\.\.|[\\/*]/.test(inner)) {
      return "__ops_temp_id__";
    }
  }

  return undefined;
}

const ITEM_CMD_SKIP_FLAGS = new Set([
  "-erroraction",
  "-ea",
  "-warningaction",
  "-wa",
  "-informationaction",
  "-ia",
  "-outvariable",
  "-ov",
  "-errorvariable",
  "-ev",
  "-filter",
  "-include",
  "-exclude",
  "-stream",
  "-itemtype",
  "-type",
  "-value",
]);

function resolvePathExpr(
  rawExpr: string,
  localVars?: LocalPathVars,
  depth = 0,
): string | undefined {
  if (depth > 8) return undefined;
  const expr = stripBalancedOuterParens(rawExpr);
  if (!expr) return undefined;

  const trimEndMatch = expr.match(/^([\s\S]+?)\.TrimEnd\s*\([^)]*\)$/i);
  if (trimEndMatch?.[1]) {
    const base = resolvePathExpr(trimEndMatch[1], localVars, depth + 1);
    if (!base || base === DOTDOT_SENTINEL) return base;
    return base.replace(/(?<![A-Za-z]:)[\\/]+$/, "") || base;
  }

  const propMatch = expr.match(/^([\s\S]+?)\.(?:FullName|Path)$/i);
  if (propMatch?.[1]) {
    return resolvePathExpr(propMatch[1], localVars, depth + 1);
  }

  if (/^\[(?:System\.)?IO\.Path\]::GetTempPath\s*\(\s*\)$/i.test(expr)) {
    return osTempRoot();
  }

  const combineMatch = expr.match(/^\[(?:System\.)?IO\.Path\]::Combine\s*\(([\s\S]+)\)$/i);
  if (combineMatch?.[1]) {
    const args = splitTopLevelDelimited(combineMatch[1], ",");
    if (args.length === 0 || !args[0]) return undefined;
    const parent = resolvePathExpr(args[0], localVars, depth + 1);
    if (!parent) return undefined;
    const children: string[] = [];
    for (const arg of args.slice(1)) {
      const child = resolveChildSegmentExpr(arg, localVars, depth + 1);
      if (child === undefined) return undefined;
      children.push(child);
    }
    return joinResolvedPath(parent, children);
  }

  if (/^(?:Join-Path|Get-Item|gi|Resolve-Path|rvpa|New-Item|ni)(?:\s|$)/i.test(expr)) {
    const tokens = tokenizePowerShellArgs(expr);
    const cmd = (tokens[0] ?? "").toLowerCase();

    if (cmd === "join-path") {
      let parentArg: string | undefined;
      const childArgs: string[] = [];
      for (let i = 1; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        const lower = tok.toLowerCase();
        if (lower === "-path") {
          parentArg = tokens[i + 1];
          i += 1;
        } else if (lower === "-childpath" || lower === "-additionalchildpath") {
          const next = tokens[i + 1];
          if (next !== undefined) childArgs.push(next);
          i += 1;
        } else if (ITEM_CMD_SKIP_FLAGS.has(lower)) {
          i += 1;
        } else if (tok.startsWith("-")) {
          // Ignore boolean switches such as -Resolve.
        } else if (parentArg === undefined) {
          parentArg = tok;
        } else {
          childArgs.push(tok);
        }
      }
      if (!parentArg || childArgs.length === 0) return undefined;
      const parent = resolvePathExpr(parentArg, localVars, depth + 1);
      if (!parent) return undefined;
      const resolvedChildren: string[] = [];
      for (const childArg of childArgs) {
        const child = resolveChildSegmentExpr(childArg, localVars, depth + 1);
        if (child === undefined) return undefined;
        resolvedChildren.push(child);
      }
      return joinResolvedPath(parent, resolvedChildren);
    }

    if (cmd === "get-item" || cmd === "gi" || cmd === "resolve-path" || cmd === "rvpa") {
      let targetArg: string | undefined;
      for (let i = 1; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        const lower = tok.toLowerCase();
        if (RM_PATH_FLAGS.has(lower)) {
          targetArg = tokens[i + 1];
          break;
        }
        if (ITEM_CMD_SKIP_FLAGS.has(lower)) {
          i += 1;
          continue;
        }
        if (tok.startsWith("-")) continue;
        targetArg = tok;
        break;
      }
      return targetArg ? resolvePathExpr(targetArg, localVars, depth + 1) : undefined;
    }

    if (cmd === "new-item" || cmd === "ni") {
      let pathArg: string | undefined;
      let nameArg: string | undefined;
      for (let i = 1; i < tokens.length; i += 1) {
        const tok = tokens[i] ?? "";
        const lower = tok.toLowerCase();
        if (RM_PATH_FLAGS.has(lower)) {
          pathArg = tokens[i + 1];
          i += 1;
        } else if (lower === "-name" || lower === "-n") {
          nameArg = tokens[i + 1];
          i += 1;
        } else if (ITEM_CMD_SKIP_FLAGS.has(lower)) {
          i += 1;
        } else if (tok.startsWith("-")) {
          // Ignore switches such as -Force.
        } else if (pathArg === undefined) {
          pathArg = tok;
        }
      }
      if (!pathArg) return undefined;
      const base = resolvePathExpr(pathArg, localVars, depth + 1);
      if (!base) return undefined;
      if (nameArg !== undefined) {
        const child = resolveChildSegmentExpr(nameArg, localVars, depth + 1);
        return child !== undefined ? joinResolvedPath(base, [child]) : undefined;
      }
      return base;
    }
  }

  const isSingleQuoted =
    expr.startsWith("'") && expr.endsWith("'") && !expr.slice(1, -1).includes("'");
  if (isSingleQuoted) {
    const inner = expr.slice(1, -1).trim();
    if (!inner || DYNAMIC_REF_RE.test(inner)) return undefined;
    return hasDotDotSegment(inner) ? DOTDOT_SENTINEL : inner;
  }

  const isDoubleQuoted =
    expr.startsWith('"') && expr.endsWith('"') && !expr.slice(1, -1).includes('"');
  const isBareToken = /^\S+$/.test(expr);
  if (isDoubleQuoted || isBareToken) {
    const inner = isDoubleQuoted ? expr.slice(1, -1) : expr;
    return expandDoubleQuotedPathExpr(inner, localVars, depth)?.trim() || undefined;
  }

  return undefined;
}

function trackLocalVarAssignment(segment: string, localVars: Map<string, string | null>): boolean {
  const psMatch = segment.match(/^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/);
  const shDeclMatch = psMatch
    ? null
    : segment.match(/^(?:export|local|readonly)\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
  const shBareMatch =
    psMatch || shDeclMatch ? null : segment.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.+)$/);
  const match = psMatch ?? shDeclMatch ?? shBareMatch;
  if (!match?.[1] || match[2] === undefined) return false;
  const name = match[1];
  const rawVal = match[2].trim();
  const isSingleQuoted =
    rawVal.startsWith("'") && rawVal.endsWith("'") && !rawVal.slice(1, -1).includes("'");
  const isDoubleQuoted =
    rawVal.startsWith('"') && rawVal.endsWith('"') && !rawVal.slice(1, -1).includes('"');
  const isBareToken = /^\S+$/.test(rawVal);
  const isSingleCmdSub = /^(?:\$\([^;&|]+\)|`[^`]+`)$/.test(rawVal);
  if (shBareMatch && !isSingleQuoted && !isDoubleQuoted && !isBareToken && !isSingleCmdSub) {
    return false;
  }

  let resolved: string | undefined;
  if (isSingleQuoted) {
    const inner = rawVal.slice(1, -1).trim();
    resolved = inner ? (hasDotDotSegment(inner) ? DOTDOT_SENTINEL : inner) : undefined;
  } else {
    resolved = resolvePathExpr(rawVal, localVars)?.trim() || undefined;
  }

  for (const existing of [...localVars.keys()]) {
    if (existing.toUpperCase() === name.toUpperCase()) localVars.delete(existing);
  }
  localVars.set(name, resolved ?? null);
  return true;
}

interface ResolvedDir {
  path: string;
  absolute: boolean;
}

function resolveTargetDir(
  base: string | undefined,
  target: string,
  localVars?: LocalPathVars,
): ResolvedDir | undefined {
  const trimmed = target.trim();
  const singleQuoted = trimmed.startsWith("'") && trimmed.endsWith("'");
  const clean = unquoteArg(trimmed);
  if (!clean) return undefined;
  const expanded = singleQuoted
    ? DYNAMIC_REF_RE.test(clean)
      ? undefined
      : hasDotDotSegment(clean)
        ? DOTDOT_SENTINEL
        : clean
    : resolvePathExpr(trimmed, localVars);
  if (!expanded || expanded === DOTDOT_SENTINEL) return undefined;
  if (isAbsolute(expanded)) return { path: expanded, absolute: true };
  return base ? { path: resolve(base, expanded), absolute: false } : undefined;
}

function resolveGitRepoForSegment(
  segment: string,
  activeCwd: string | undefined,
  fallbackCwd: string | undefined,
  localVars?: LocalPathVars,
): { cwd: string | undefined; overridden: boolean } {
  const tokens = tokenizeArgs(segment);
  const gitIdx = tokens.findIndex((t) => /^git(?:\.exe)?$/i.test(t));
  if (gitIdx === -1) return { cwd: activeCwd ?? fallbackCwd, overridden: false };

  let effectiveCwd = activeCwd;
  let overridden = false;
  for (let i = gitIdx + 1; i < tokens.length; i += 1) {
    const tok = tokens[i] ?? "";
    if (!tok.startsWith("-")) break;
    if (tok === "-C") {
      const next = tokens[i + 1];
      if (!next) return { cwd: fallbackCwd, overridden: false };
      const resolved = resolveTargetDir(effectiveCwd ?? fallbackCwd, next, localVars);
      if (!resolved) return { cwd: fallbackCwd, overridden: false };
      effectiveCwd = resolved.path;
      if (resolved.absolute) overridden = true;
      i += 1;
      continue;
    }
    if (tok.startsWith("-C") && tok.length > 2) {
      const resolved = resolveTargetDir(effectiveCwd ?? fallbackCwd, tok.slice(2), localVars);
      if (!resolved) return { cwd: fallbackCwd, overridden: false };
      effectiveCwd = resolved.path;
      if (resolved.absolute) overridden = true;
      continue;
    }
    if (tok === "-c" || tok === "--git-dir" || tok === "--work-tree") {
      i += 1;
    }
  }
  return { cwd: effectiveCwd ?? fallbackCwd, overridden };
}

interface DirFrame {
  dir: string | undefined;
  uncertain: boolean;
}

function gitTargetsEnvBranch(p: CanonicalHookInput, ruleRe: RegExp): boolean {
  const baseCwd = p.cwd || p.workspaceRoots?.[0];
  if (!p.command) {
    return Boolean(baseCwd) && ENV_BRANCH_RE.test(currentBranch(baseCwd) ?? "");
  }

  const normalized = normalizeCommand(p.command);
  const dirStack: DirFrame[] = [{ dir: baseCwd, uncertain: false }];
  const localVars = new Map<string, string | null>();
  const currentFrame = (): DirFrame =>
    dirStack[dirStack.length - 1] ?? { dir: baseCwd, uncertain: false };

  for (const rawSegment of splitShellSegments(normalized)) {
    const segment = rawSegment
      .replace(/^(?:try|finally)\s*\{\s*/i, "")
      .replace(/\}$/, "")
      .trim();
    if (!segment) continue;

    if (trackLocalVarAssignment(segment, localVars)) {
      continue;
    }

    if (/^(?:popd|Pop-Location)(?:\s|$)/i.test(segment)) {
      if (dirStack.length > 1) dirStack.pop();
      continue;
    }

    const pushMatch = segment.match(
      /^(?:pushd|Push-Location)\s+(?:-(?:Path|LiteralPath)\s+)?("[^"]+"|'[^']+'|\S+)/i,
    );
    if (pushMatch?.[1]) {
      const cur = currentFrame();
      const resolved = resolveTargetDir(cur.dir, pushMatch[1], localVars);
      dirStack.push(
        resolved
          ? { dir: resolved.path, uncertain: resolved.absolute ? false : cur.uncertain }
          : { dir: baseCwd, uncertain: true },
      );
      continue;
    }

    const cdMatch = segment.match(
      /^(?:cd(?:\s+\/d)?|chdir|Set-Location|sl)\s+(?:-(?:Path|LiteralPath)\s+)?("[^"]+"|'[^']+'|\S+)/i,
    );
    if (cdMatch?.[1]) {
      const cur = currentFrame();
      const resolved = resolveTargetDir(cur.dir, cdMatch[1], localVars);
      dirStack[dirStack.length - 1] = resolved
        ? { dir: resolved.path, uncertain: resolved.absolute ? false : cur.uncertain }
        : { dir: baseCwd, uncertain: true };
      continue;
    }

    if (!ruleRe.test(segment)) continue;
    const cur = currentFrame();
    const target = resolveGitRepoForSegment(segment, cur.dir, baseCwd, localVars);
    if (
      cur.uncertain &&
      !target.overridden &&
      baseCwd &&
      ENV_BRANCH_RE.test(currentBranch(baseCwd) ?? "")
    ) {
      return true;
    }
    if (target.cwd && ENV_BRANCH_RE.test(currentBranch(target.cwd) ?? "")) {
      return true;
    }
  }

  return false;
}

const PUSH_RULE_RE = re(`${GIT}push\\b(?!${A}\\s--tags${END})`, "");
const COMMIT_RULE_RE = re(
  `${GIT}(?:commit|merge|cherry-pick|revert|am)\\b(?!${A}\\s--(?:abort|quit|continue|skip)${END})`,
  "",
);

/** `<github-user>/<type>/<kebab-name>` work branches (not environment branches). */
export const WORK_BRANCH_RE = new RegExp(
  `^[A-Za-z0-9][A-Za-z0-9-]*/(?:${BRANCH_TYPES.join("|")})/[a-z0-9][a-z0-9._-]*$`,
);

export function assertWorkBranch(branch: string): void {
  if (!WORK_BRANCH_RE.test(branch)) {
    throw new Error(
      `Branch '${branch}' must be <github-user>/<type>/<kebab-name> with type one of: ${BRANCH_TYPES.join(", ")}.`,
    );
  }
}

const BRANCH_BODY = String.raw`(?:${ENV_BRANCHES}|[A-Za-z0-9][A-Za-z0-9-]*\/(?:${BRANCH_TYPES.join("|")})\/[a-z0-9][a-z0-9._-]*)`;
const BRANCH_NAME = `(?:"${BRANCH_BODY}"|'${BRANCH_BODY}'|${BRANCH_BODY})${END}`;
const BRANCH_CREATE_PREFIX = `${GIT}(?:(?:checkout|switch)\\b${A}\\s(?:-[bBcC]|--(?:force-)?create)\\s+|branch\\s+(?!-)|worktree\\s+add\\b${A}\\s-[bB]\\s+)`;
const DYNAMIC_BRANCH_ARG = String.raw`(?:"[^"]*[$%\x60][^"]*"|\$\([^;&|]*\)|[^\s;&|"']*[$%\x60][^\s;&|]*)${END}`;

export const GITOPS_RULES: ShellRule[] = [
  {
    id: "git-push-env-branch",
    decision: "deny",
    re: re(`${GIT}push\\b(?=${A}\\s(?:\\S*:)?(?:refs\\/heads\\/)?${ENV_BRANCHES}${END})`, ""),
    reason:
      "Environment branches (main, dev, qa, staging) change only through pull requests. Push a `<user>/<type>/<name>` branch and open a PR.",
  },
  {
    id: "git-push-from-env-branch",
    decision: "deny",
    re: PUSH_RULE_RE,
    when: (p) => gitTargetsEnvBranch(p, PUSH_RULE_RE),
    reason:
      "You are on an environment branch; pushing it bypasses the PR flow. Create a `<user>/<type>/<name>` branch first.",
  },
  {
    id: "git-commit-env-branch",
    decision: "deny",
    re: COMMIT_RULE_RE,
    when: (p) => gitTargetsEnvBranch(p, COMMIT_RULE_RE),
    reason:
      "No direct commits on environment branches (main, dev, qa, staging). Run `git switch -c <user>/<type>/<name>` and commit there.",
  },
  {
    id: "git-branch-name",
    decision: "deny",
    re: re(`${BRANCH_CREATE_PREFIX}(?!${BRANCH_NAME})(?!${DYNAMIC_BRANCH_ARG})[^\\s;&|-]`, ""),
    reason: `Branch names must be \`<github-user>/<type>/<kebab-name>\` with type one of ${BRANCH_TYPES.join(", ")} (env branches: main, dev, qa, staging).`,
  },
  {
    id: "git-branch-name-unresolved",
    decision: "deny",
    re: re(`${BRANCH_CREATE_PREFIX}${DYNAMIC_BRANCH_ARG}`, ""),
    reason:
      "Branch name uses an unresolved variable or shell expression. Pass a literal `<github-user>/<type>/<kebab-name>` branch name, or assign a simple literal in the same command (e.g. `$branch = 'user/feat/my-fix'; git switch -c $branch`).",
  },
];

export const DATABASE_RULES: ShellRule[] = [
  {
    id: "sql-drop",
    decision: "deny",
    re: /\bDROP\s+(?:DATABASE|SCHEMA|TABLE|KEYSPACE|OWNED\s+BY|USER|ROLE)\b/i,
    reason: "Dropping databases, schemas, tables or roles is not allowed from the agent.",
  },
  {
    id: "sql-truncate",
    decision: "deny",
    re: /\bTRUNCATE\s+(?:TABLE\b|[\w."`[\]]+\s*(?:;|,|CASCADE\b|RESTART\b|["'`]|$))/i,
    reason: "TRUNCATE deletes every row and cannot be rolled back on most engines.",
  },
  {
    id: "sql-delete-all",
    decision: "deny",
    re: /\bDELETE\s+FROM\s+[\w."`[\]]+\s*(?:;|["'`]|$)/i,
    reason: "DELETE without a WHERE clause removes every row.",
  },
  {
    id: "sql-update-all",
    decision: "ask",
    re: /\bUPDATE\s+[\w."`[\]]+\s+SET\b(?![^;"'`]*\bWHERE\b)/i,
    reason: "UPDATE without a WHERE clause changes every row.",
  },
  {
    id: "sql-alter-drop",
    decision: "ask",
    re: /\bALTER\s+TABLE\b[^;]*\bDROP\b/i,
    reason: "Dropping a column or constraint loses data.",
  },
  {
    id: "nosql-flush",
    decision: "deny",
    re: /\b(?:FLUSHALL|FLUSHDB)\b|\bdropDatabase\s*\(|\bdb\.\w+\.drop\s*\(\s*\)|\bdeleteMany\s*\(\s*\{\s*\}\s*\)/i,
    reason: "Flushing or dropping a key-value or document store is not allowed from the agent.",
  },
  {
    id: "db-cli-drop",
    decision: "deny",
    re: re(
      `${CMD}(?:dropdb|dropuser)\\b|\\bmysqladmin\\b.*\\bdrop\\b|\\bpg_restore\\b.*\\s--clean\\b`,
    ),
    reason:
      "Dropping or overwriting a database from the command line is not allowed from the agent.",
  },
  {
    id: "db-reset",
    decision: "deny",
    re: re(
      [
        String.raw`\bprisma\s+migrate\s+reset\b`,
        String.raw`\bprisma\s+db\s+push\b.*--(?:force-reset|accept-data-loss)\b`,
        String.raw`\b(?:rails|rake|bin\/rails)\s+db:(?:drop|reset|purge|schema:load|truncate_all)\b`,
        String.raw`\bartisan\s+(?:migrate:(?:fresh|reset|refresh)|db:wipe)\b`,
        String.raw`\balembic\s+downgrade\s+base\b`,
        String.raw`\bflyway\b.*\bclean\b`,
        String.raw`\bflywayClean\b`,
        String.raw`\bmanage\.py\s+(?:flush|reset_db|sqlflush)\b`,
        String.raw`\bsupabase\s+db\s+reset\b`,
        String.raw`\bsequelize(?:-cli)?\s+db:drop\b`,
        String.raw`\btypeorm\b.*\bschema:drop\b`,
        String.raw`\bdotnet\s+ef\s+database\s+drop\b`,
        String.raw`\bliquibase\b.*\b(?:dropAll|drop-all)\b`,
        String.raw`\bdrizzle-kit\s+drop\b`,
        String.raw`\bknex\s+migrate:rollback\b.*--all\b`,
        String.raw`\bmix\s+ecto\.(?:drop|reset)\b`,
        String.raw`\b(?:diesel|sqlx)\s+database\s+(?:drop|reset)\b`,
      ].join("|"),
    ),
    reason: "Resetting or dropping a database through a migration tool deletes all data.",
  },
  {
    id: "db-rollback",
    decision: "ask",
    re: /\balembic\s+downgrade\b|\b(?:rails|rake)\s+db:rollback\b|\bartisan\s+migrate:rollback\b|\bknex\s+migrate:(?:rollback|down)\b|\bflyway\b.*\bundo\b|\bprisma\s+migrate\s+resolve\b.*--rolled-back\b|\bsequelize(?:-cli)?\s+db:migrate:undo\b/i,
    reason: "Rolling back migrations can drop columns or tables.",
  },
  {
    id: "cloud-db-delete",
    decision: "deny",
    re: re(
      [
        String.raw`\bgcloud\s+(?:sql\s+(?:instances|databases)|spanner\s+(?:instances|databases)|firestore\s+databases|redis\s+instances|bigtable\s+instances)\s+delete\b`,
        String.raw`\baz\s+(?:sql|postgres|mysql|cosmosdb|redis|mariadb)\b.*\bdelete\b`,
        String.raw`\bneonctl\s+(?:projects?|branches?|databases?)\s+(?:delete|rm)\b`,
        String.raw`\bpscale\s+(?:database|branch)\s+delete\b`,
        String.raw`\bsupabase\s+projects\s+delete\b`,
        String.raw`\bturso\s+db\s+destroy\b`,
        String.raw`\bfly(?:ctl)?\s+(?:postgres|pg|mpg|volumes?|apps?)\s+(?:destroy|delete)\b`,
        String.raw`\bheroku\s+(?:pg:reset|addons:destroy|apps:destroy)\b`,
        String.raw`\batlas\s+clusters?\s+delete\b`,
        String.raw`\bupstash\s+(?:redis|kafka|vector)\s+delete\b`,
      ].join("|"),
    ),
    reason: "Deleting managed databases or their volumes is not allowed from the agent.",
  },
  {
    id: "docker-volume-destroy",
    decision: "deny",
    re: /\b(?:docker|podman)(?:-compose|\s+compose)\s+down\b.*\s(?:-v|--volumes)\b|\b(?:docker|podman)\s+volume\s+(?:rm|remove|prune)\b|\b(?:docker|podman)\s+system\s+prune\b.*--volumes\b/i,
    reason: "Removing container volumes deletes the data of local databases.",
  },
  {
    id: "docker-prune",
    decision: "ask",
    re: /\b(?:docker|podman)\s+(?:system|image|container|builder)\s+prune\b/i,
    reason: "Pruning Docker resources removes images and containers that may be needed.",
  },
  {
    id: "k8s-destroy-data",
    decision: "deny",
    re: /\bkubectl\s+delete\s+(?:ns|namespaces?|pv|pvc|persistentvolumes?|persistentvolumeclaims?|statefulsets?|sts|crds?|customresourcedefinitions?|nodes?)\b|\bkubectl\s+delete\b.*\s--all\b|\bhelm\s+(?:uninstall|delete)\b.*--all\b/i,
    reason:
      "Deleting namespaces, volumes, stateful sets or everything at once is not allowed from the agent.",
  },
  {
    id: "k8s-delete",
    decision: "ask",
    re: /\b(?:kubectl\s+(?:delete|drain|cordon|scale|replace\s+--force)|helm\s+(?:uninstall|delete|rollback))\b/i,
    reason: "Disruptive Kubernetes operation.",
  },
  {
    id: "iac-destroy",
    decision: "deny",
    re: /\b(?:terraform|tofu|terragrunt|pulumi|cdk|cdktf|sst|serverless|sls)\s+(?:run-all\s+)?(?:destroy|remove)\b|\b(?:terraform|tofu)\s+apply\b.*\s-destroy\b/i,
    reason: "Destroying infrastructure is not allowed from the agent; ask the user to run it.",
  },
  {
    id: "iac-unreviewed",
    decision: "ask",
    re: /\b(?:terraform|tofu|terragrunt)\s+(?:apply\b.*-auto-approve|state\s+(?:rm|mv|push|replace-provider)|workspace\s+delete|import|force-unlock)\b|\bpulumi\s+(?:up\b.*(?:--yes|-y)\b|state\s+delete|stack\s+rm)\b|\bcdk\s+deploy\b.*--require-approval[ =]never\b/i,
    reason: "Infrastructure-as-code change without review.",
  },
];

const DOTNET_DIR_DELETE_RE = /\[(?:System\.)?IO\.Directory\]::Delete\s*\(/i;
const RECURSIVE_DELETE_SEG_RE = re(
  `(?:${CMD}\\brm\\b(?=${A_RM}\\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\b)|${CMD}\\b(?:Remove-Item|ri|rmdir|del|erase|rd)\\b(?=${A_RM}\\s(?:-r(?:ecurse)?|\\/s)\\b)|\\[(?:System\\.)?IO\\.Directory\\]::Delete\\s*\\()`,
);
const RM_SKIP_VALUE_FLAGS = new Set([
  "-erroraction",
  "-ea",
  "-warningaction",
  "-wa",
  "-informationaction",
  "-ia",
  "-outvariable",
  "-ov",
  "-errorvariable",
  "-ev",
  "-include",
  "-exclude",
  "-filter",
  "-stream",
]);
const RM_PATH_FLAGS = new Set(["-path", "-literalpath", "-lp"]);

function normalizeRootForCompare(p: string): string {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

function isDriveOrFsRoot(candidate: string): boolean {
  const norm = normalizeRootForCompare(candidate);
  return norm === "/" || /^[a-z]:\\?$/i.test(norm);
}

function isSameOrAncestorPath(candidate: string, protectedRoot: string): boolean {
  const normCandidate = normalizeRootForCompare(candidate);
  const normRoot = normalizeRootForCompare(protectedRoot);
  if (normCandidate === normRoot) return true;
  const prefix = normCandidate.endsWith(sep) ? normCandidate : `${normCandidate}${sep}`;
  return normRoot.startsWith(prefix);
}

function splitSubBlocks(rawSegment: string): string[] {
  const blocks: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let exprBraceDepth = 0;
  for (let i = 0; i < rawSegment.length; i += 1) {
    const ch = rawSegment[i] ?? "";
    const prev = i > 0 ? (rawSegment[i - 1] ?? "") : "";
    if (quote) {
      current += ch;
      const escapedDoubleQuote =
        quote === '"' && prev === "\\" && rawSegment.indexOf('"', i + 1) !== -1;
      if (ch === quote && !escapedDoubleQuote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "{" && (prev === "$" || prev === "@" || exprBraceDepth > 0)) {
      exprBraceDepth += 1;
      current += ch;
      continue;
    }
    if (ch === "}" && exprBraceDepth > 0) {
      exprBraceDepth -= 1;
      current += ch;
      continue;
    }
    if (ch === "{" || ch === "}") {
      const cleaned = current.replace(/^(?:try|finally|else|catch)\b\s*/i, "").trim();
      if (cleaned) blocks.push(cleaned);
      current = "";
      continue;
    }
    current += ch;
  }
  const tail = current.replace(/^(?:try|finally|else|catch)\b\s*/i, "").trim();
  if (tail) blocks.push(tail);
  return blocks;
}

function unwrapNestedShellBody(segment: string): string | undefined {
  const shellMatch = segment.match(
    /^(?:pwsh|powershell|bash|sh|zsh|dash|ksh)(?:\.exe)?\b[^;&|]*?\s(?:-Command|-[a-zA-Z]*c|--command|--eval|-e)\s+("[\s\S]+"|'[\s\S]+')$/i,
  );
  if (shellMatch?.[1]) {
    const body = shellMatch[1];
    const inner = body.slice(1, -1);
    return body.startsWith('"') ? inner.replace(/\\"/g, '"') : inner;
  }
  const cmdMatch = segment.match(/^cmd(?:\.exe)?\s+\/[ck]\s+([\s\S]+)$/i);
  if (cmdMatch?.[1]) {
    const body = cmdMatch[1].trim();
    if (
      (body.startsWith('"') && body.endsWith('"')) ||
      (body.startsWith("'") && body.endsWith("'"))
    ) {
      return body.slice(1, -1);
    }
    return body;
  }
  return undefined;
}

function expandSegmentsWithNestedShells(command: string): string[] {
  const out: string[] = [];
  for (const rawSegment of splitShellSegments(command)) {
    const inner = unwrapNestedShellBody(rawSegment.trim());
    if (inner) {
      for (const nestedSeg of splitShellSegments(inner)) {
        out.push(...splitSubBlocks(nestedSeg));
      }
    } else {
      out.push(...splitSubBlocks(rawSegment));
    }
  }
  return out;
}

function extractDotnetDirectoryDeleteTargets(segment: string): string[] {
  const targets: string[] = [];
  const callRe = /\[(?:System\.)?IO\.Directory\]::Delete\s*\(/gi;
  let match: RegExpExecArray | null = callRe.exec(segment);
  while (match) {
    let parenDepth = 1;
    let quote: '"' | "'" | null = null;
    let j = match.index + match[0].length;
    const argStart = j;
    while (j < segment.length && parenDepth > 0) {
      const ch = segment[j] ?? "";
      if (quote) {
        if (ch === quote && segment[j - 1] !== "\\") quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        parenDepth += 1;
      } else if (ch === ")") {
        parenDepth -= 1;
      }
      j += 1;
    }
    if (parenDepth === 0) {
      const argsText = segment.slice(argStart, j - 1);
      const commaArgs = splitTopLevelDelimited(argsText, ",");
      if (commaArgs[0]) targets.push(commaArgs[0]);
    }
    match = callRe.exec(segment);
  }
  return targets;
}

function targetHitsProtectedRoot(
  rawTarget: string,
  curDir: string | undefined,
  localVars: LocalPathVars,
  protectedRoots: readonly string[],
): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed) return false;

  const singleQuoted =
    trimmed.startsWith("'") && trimmed.endsWith("'") && !trimmed.slice(1, -1).includes("'");
  let resolvedPath: string | undefined;
  if (singleQuoted) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner || DYNAMIC_REF_RE.test(inner)) return false;
    if (hasDotDotSegment(inner)) return true;
    resolvedPath = inner;
  } else {
    const normalizedInput = process.platform === "win32" ? trimmed : trimmed.replace(/\\/g, "/");
    resolvedPath = resolvePathExpr(normalizedInput, localVars);
  }

  if (!resolvedPath) return false;
  if (resolvedPath === DOTDOT_SENTINEL || hasDotDotSegment(resolvedPath)) return true;

  const stripped =
    resolvedPath === "*" ? "." : resolvedPath.replace(/[\\/]+\*$/, "") || resolvedPath;
  const candidate = isAbsolute(stripped)
    ? stripped
    : curDir
      ? resolve(curDir, stripped)
      : undefined;
  if (!candidate) return false;

  const candidatePath = process.platform === "win32" ? candidate : candidate.replace(/\\/g, "/");
  if (isDriveOrFsRoot(candidatePath)) return true;
  return protectedRoots.some((root) => isSameOrAncestorPath(candidatePath, root));
}

function recursiveDeleteTargetsProtectedRoot(p: CanonicalHookInput): boolean {
  if (!p.command) return false;
  const baseCwd = p.cwd || p.workspaceRoots?.[0];
  const envRoots = ["TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE"]
    .map((k) => lookupEnv(k))
    .filter((v): v is string => Boolean(v && isAbsolute(v)));
  const protectedRoots = [
    tmpdir(),
    homedir(),
    ...(process.platform === "win32" ? [] : ["/tmp"]),
    ...envRoots,
    ...(p.workspaceRoots ?? []),
    ...(p.cwd ? [p.cwd] : []),
  ].filter(Boolean);
  if (protectedRoots.length === 0) return false;

  const normalized = normalizeCommand(p.command);
  const dirStack: DirFrame[] = [{ dir: baseCwd, uncertain: false }];
  const localVars = new Map<string, string | null>();
  const currentFrame = (): DirFrame =>
    dirStack[dirStack.length - 1] ?? { dir: baseCwd, uncertain: false };

  for (const segment of expandSegmentsWithNestedShells(normalized)) {
    if (trackLocalVarAssignment(segment, localVars)) continue;

    if (/^(?:popd|Pop-Location)(?:\s|$)/i.test(segment)) {
      if (dirStack.length > 1) dirStack.pop();
      continue;
    }
    const pushMatch = segment.match(
      /^(?:pushd|Push-Location)\s+(?:-(?:Path|LiteralPath)\s+)?("[^"]+"|'[^']+'|\S+)/i,
    );
    if (pushMatch?.[1]) {
      const cur = currentFrame();
      const resolved = resolveTargetDir(cur.dir, pushMatch[1], localVars);
      dirStack.push(
        resolved
          ? { dir: resolved.path, uncertain: resolved.absolute ? false : cur.uncertain }
          : { dir: baseCwd, uncertain: true },
      );
      continue;
    }
    const cdMatch = segment.match(
      /^(?:cd(?:\s+\/d)?|chdir|Set-Location|sl)\s+(?:-(?:Path|LiteralPath)\s+)?("[^"]+"|'[^']+'|\S+)/i,
    );
    if (cdMatch?.[1]) {
      const cur = currentFrame();
      const resolved = resolveTargetDir(cur.dir, cdMatch[1], localVars);
      dirStack[dirStack.length - 1] = resolved
        ? { dir: resolved.path, uncertain: resolved.absolute ? false : cur.uncertain }
        : { dir: baseCwd, uncertain: true };
      continue;
    }

    if (!RECURSIVE_DELETE_SEG_RE.test(segment)) continue;
    const cur = currentFrame();

    if (DOTNET_DIR_DELETE_RE.test(segment)) {
      for (const target of extractDotnetDirectoryDeleteTargets(segment)) {
        if (targetHitsProtectedRoot(target, cur.dir, localVars, protectedRoots)) {
          return true;
        }
      }
    }

    const tokens = tokenizePowerShellArgs(segment);
    const verbIdx = tokens.findIndex((t) => /^(?:rm|Remove-Item|ri|rmdir|del|erase|rd)$/i.test(t));
    if (verbIdx === -1) continue;

    for (let i = verbIdx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (tok === "#") break;
      const lower = tok.toLowerCase();
      if (RM_SKIP_VALUE_FLAGS.has(lower)) {
        i += 1;
        continue;
      }
      let rawTarget: string | undefined;
      if (RM_PATH_FLAGS.has(lower)) {
        rawTarget = tokens[i + 1];
        i += 1;
      } else if (tok.startsWith("-") || /^\/[a-z]$/i.test(tok)) {
        continue;
      } else {
        rawTarget = tok;
      }
      if (!rawTarget) continue;
      for (const part of splitTopLevelDelimited(rawTarget, ",")) {
        if (targetHitsProtectedRoot(part, cur.dir, localVars, protectedRoots)) {
          return true;
        }
      }
    }
  }
  return false;
}

export const FILESYSTEM_RULES: ShellRule[] = [
  {
    id: "rm-tree",
    decision: "deny",
    re: re(
      `${CMD}\\brm\\b(?=${A_RM}\\s(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\b)${A_RM}\\s${UNIX_TARGET}${END_BLOCK}`,
    ),
    reason: "Recursive delete of a root, home, OS temp root, current, parent or .git directory.",
  },
  {
    id: "ps-remove-tree",
    decision: "deny",
    re: re(
      `(?:${CMD}\\b(?:Remove-Item|ri|rm|rmdir|del|erase|rd)\\b(?=${A_RM}\\s(?:-r(?:ecurse)?|\\/s)\\b)${A_RM_OUTER}(?<!\\b-(?:Include|Exclude|Filter))\\s${WIN_TARGET}${END_BLOCK}|\\[(?:System\\.)?IO\\.Directory\\]::Delete\\s*\\(\\s*${WIN_TARGET}\\s*(?:,|\\)))`,
    ),
    reason:
      "Recursive delete of a drive, home, OS temp root, current, parent, system or .git directory.",
  },
  {
    id: "protected-root-remove-tree",
    decision: "deny",
    re: RECURSIVE_DELETE_SEG_RE,
    when: (p) => recursiveDeleteTargetsProtectedRoot(p),
    reason:
      "Recursive delete of a workspace root, home directory, or OS temp root is not allowed; delete only a named disposable subdirectory.",
  },
  {
    id: "disk-destroy",
    decision: "deny",
    re: re(
      `${CMD}(?:mkfs(?:\\.\\w+)?|fdisk|sfdisk|parted|wipefs|diskpart|format(?:\\.com)?\\s+[A-Za-z]:)|\\b(?:Format-Volume|Clear-Disk|Initialize-Disk|Remove-Partition)\\b|\\bdd\\b.*\\bof=\\/dev\\/|>\\s*\\/dev\\/(?:sd|hd|nvme|disk|xvd)`,
    ),
    reason: "Formatting or overwriting disks is not allowed.",
  },
  {
    id: "secure-erase",
    decision: "deny",
    re: re(`${CMD}(?:shred|srm|wipe)\\b|\\bcipher\\s+\\/w\\b|\\bsdelete\\b`),
    reason: "Secure erase makes deleted data unrecoverable.",
  },
  {
    id: "chmod-tree",
    decision: "deny",
    re: re(
      `\\b(?:chmod|chown|chgrp)\\s+(?:-\\w+\\s+)*-[a-zA-Z]*R[a-zA-Z]*\\s+(?:\\S+\\s+)?${UNIX_TARGET}${END_BLOCK}|\\bicacls\\s+[A-Za-z]:\\\\?\\s.*\\/(?:grant|reset)\\b.*\\/t\\b|\\btakeown\\b.*\\/r\\b`,
    ),
    reason: "Recursively changing ownership or permissions of a root or home directory.",
  },
];

export interface WinSandboxContext {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

const REMOTE_HTTPS_URL = String.raw`https:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#"'\s;&|{})]|$))[^\s"';&|{}]+`;
const WIN_SCHANNEL_TOOL = String.raw`(?:^|[;&|(\x60"'\s{}])(?:(?:[A-Za-z]:[\\/][^;&|]*[\\/])?curl\.exe|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)(?=\s|["')]|;|&|\||$)`;
const LOOPBACK_URI_ARG = String.raw`\s-Uri(?:\s+|=)['"]?https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#"'\s;&|{})]|$)`;
const A_SCHANNEL = "[^;&|{}]*";
const WIN_SCHANNEL_HTTPS_RE = re(
  `${WIN_SCHANNEL_TOOL}(?!${A_SCHANNEL}\\s(?:--insecure|-SkipCertificateCheck)(?=\\s|$|;|&|\\||"|'|\\}|:\\$?true\\b))(?!${A_SCHANNEL}${LOOPBACK_URI_ARG})${A_SCHANNEL}(?:\\s|--?[A-Za-z0-9_-]+=)['"]?${REMOTE_HTTPS_URL}`,
);

/** True when running on Windows inside a proxy sandbox that sets proxy and CA bundle env vars. */
export function isWinSandboxSchannelEnv(ctx: WinSandboxContext = {}): boolean {
  if ((ctx.platform ?? process.platform) !== "win32") return false;
  const env = ctx.env ?? process.env;
  const hasProxy = Boolean(lookupEnv("https_proxy", env) || lookupEnv("http_proxy", env));
  const hasCaBundle = Boolean(lookupEnv("SSL_CERT_FILE", env) || lookupEnv("CURL_CA_BUNDLE", env));
  return hasProxy && hasCaBundle;
}

/** Builds the Windows Schannel HTTPS sandbox guardrail with an optional platform/env context for testing. */
export function winSandboxSchannelRule(ctx?: WinSandboxContext): ShellRule {
  return {
    id: "win-sandbox-schannel-https",
    decision: "ask",
    re: WIN_SCHANNEL_HTTPS_RE,
    when: () => isWinSandboxSchannelEnv(ctx),
    reason:
      "Windows Schannel/CryptoAPI tools ignore SSL_CERT_FILE/CURL_CA_BUNDLE in proxy sandboxes (The SSL connection could not be established / HTTP 000). Use Node.js fetch() (NODE_EXTRA_CA_CERTS), Python requests (REQUESTS_CA_BUNDLE), or an installed MCP server instead.",
  };
}

export const SYSTEM_RULES: ShellRule[] = [
  {
    id: "system-power",
    decision: "deny",
    re: re(
      `${CMD}(?:shutdown|reboot|halt|poweroff|init\\s+[06])\\b|\\b(?:Stop-Computer|Restart-Computer)\\b|\\bsystemctl\\s+(?:poweroff|reboot|halt|kexec)\\b`,
    ),
    reason: "Shutting down or rebooting the machine is not allowed.",
  },
  {
    id: "kill-everything",
    decision: "deny",
    re: /\bkill\s+-(?:9|KILL)\s+-1\b|\btaskkill\b[^;&|{}]*\/IM\s+(?:explorer|svchost|csrss|winlogon|lsass|wininit|services)(?:\.exe)?\b|:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/i,
    reason: "Killing every process or critical system processes is not allowed.",
  },
  {
    id: "security-disable",
    decision: "deny",
    re: /\bSet-MpPreference\b.*-Disable\w+\s+(?:\$true|1)\b|\bAdd-MpPreference\b.*-ExclusionPath\b|\bnetsh\s+advfirewall\s+set\b.*\bstate\s+off\b|\bSet-NetFirewallProfile\b.*-Enabled\s+(?:False|\$false|0)\b|\bufw\s+disable\b|\bsetenforce\s+0\b|\bsystemctl\s+(?:stop|disable|mask)\s+(?:firewalld|ufw|apparmor|auditd|nftables)\b|\bspctl\s+--master-disable\b|\bcsrutil\s+disable\b/i,
    reason: "Disabling antivirus, firewalls or OS security controls is not allowed.",
  },
  {
    id: "registry-delete",
    decision: "deny",
    re: /\breg(?:\.exe)?\s+delete\s+HK|\bRemove-Item(?:Property)?\b.*\bHK(?:LM|CU|CR|U|CC):/i,
    reason: "Deleting Windows registry keys is not allowed.",
  },
  {
    id: "execution-policy",
    decision: "ask",
    re: /\bSet-ExecutionPolicy\s+(?:-ExecutionPolicy\s+)?(?:Unrestricted|Bypass)\b/i,
    reason: "Loosening the PowerShell execution policy.",
  },
  {
    id: "pipe-to-shell",
    decision: "ask",
    re: /\b(?:curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b|\|\s*(?:iex|Invoke-Expression)\b/i,
    reason: "Piping a remote script into a shell.",
  },
  winSandboxSchannelRule(),
];

export const RELEASE_RULES: ShellRule[] = [
  {
    id: "package-publish",
    decision: "ask",
    re: /\b(?:npm|pnpm|yarn|bun)\s+publish\b|\b(?:uv|poetry|cargo|hatch|flit)\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b|\bdotnet\s+nuget\s+push\b|\bgradlew(?:\.bat)?\b.*\bpublish(?!ToMavenLocal)\w*\b|\bmvnw?\b.*\bdeploy\b|\b(?:docker|podman)\s+(?:push|buildx\s+build\b.*--push)\b/i,
    reason: "Publishing a package or image is public and hard to undo.",
  },
];

export const SECRET_RULES: ShellRule[] = [
  {
    id: "secret-file-read",
    decision: "ask",
    re: /\b(?:cat|type|Get-Content|gc|less|more|head|tail|bat|nl|xxd|base64|Copy-Item|cp|scp)\b[^;&|]*(?:\.ssh[\\/]id_|\.ssh[\\/][^\s"']*\.pem|\.aws[\\/]credentials|\.docker[\\/]config\.json|\.kube[\\/]config|\.netrc|\.pgpass|\.git-credentials|\.npmrc|\.pypirc|gcloud[\\/](?:credentials|application_default)|\.azure[\\/](?:accessTokens|msal_token_cache)|\.cli-m365-(?:msal|tokens|msal-cache)\.json|\.ops[\\/](?:msgraph|google)[\\/])/i,
    reason: "Reading a credential file into the agent context.",
  },
  {
    id: "secret-token-print",
    decision: "ask",
    re: /\bgh\s+auth\s+token\b|\baws\s+(?:configure\s+export-credentials|sts\s+get-session-token|ecr\s+get-login-password)\b|\bgcloud\s+auth\s+(?:print-access-token|print-identity-token)\b|\baz\s+account\s+get-access-token\b|\bdoctl\s+auth\s+token\b|\bm365\s+util\s+accesstoken\s+get\b|\bvercel\s+(?:whoami\s+--token|tokens?\s+(?:ls|add))\b/i,
    reason: "Printing an access token into the agent context.",
  },
];

// Paths that hold the guardrails themselves or their configuration.
const GUARD_PATHS = String.raw`(?:\.ops[\\/](?:config\.json|audit)|\.cursor[\\/](?:hooks\.json|hooks[\\/]|plugins[\\/])|ops-core[\\/](?:hooks|lib)[\\/]|[\\/]hooks[\\/]hooks\.json)`;
const WRITE_OPS = String.raw`(?:(?<![=-])>|\b(?:Set-Content|Add-Content|Out-File|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|ni|sc|ac|rm|rmdir|mv|cp|del|erase|rd|ren|move|copy|tee|truncate|unlink|ln|mklink|attrib|chmod|icacls)\b|\bsed\s+(?:-\w+\s+)*-i|\b(?:writeFile|appendFile|rmSync|unlinkSync|renameSync|copyFile|cpSync|symlink|WriteAll|AppendAll|write_text|write_bytes|rmtree)\w*)`;

/** Rules that config overrides can never relax. */
export const TAMPER_RULES: ShellRule[] = [
  {
    id: "guard-tamper",
    decision: "deny",
    re: re(`(?=.*${GUARD_PATHS})(?=.*${WRITE_OPS})`),
    reason:
      "Changing or removing the ops guardrails, their config or the audit trail is not allowed from the agent.",
  },
  {
    id: "guard-privileged-env",
    decision: "deny",
    re: /\bOPS_ALLOW_PRIVILEGED\s*=|\$env:OPS_ALLOW_PRIVILEGED\b|\bsetx?\s+OPS_ALLOW_PRIVILEGED\b|\bOPS_CONFIG\s*=|\$env:OPS_CONFIG\b/i,
    reason: "Enabling privileged tools or swapping the ops config is the user's decision.",
  },
];

export const SHELL_RULES: ShellRule[] = [
  ...TAMPER_RULES,
  ...GIT_RULES,
  ...GITOPS_RULES,
  ...DATABASE_RULES,
  ...FILESYSTEM_RULES,
  ...SYSTEM_RULES,
  ...RELEASE_RULES,
  ...SECRET_RULES,
];

const TAMPER_IDS = new Set(TAMPER_RULES.map((r) => r.id));
const DECISIONS = new Set<unknown>(["allow", "ask", "deny"] satisfies Decision[]);

/** Apply `guardrails.shell.overrides` ({ ruleId: "allow" | "ask" | "deny" }); tamper rules stay deny. */
export function withOverrides(
  rules: ShellRule[],
  overrides: Partial<Record<string, Decision>> = {},
): ShellRule[] {
  return rules
    .map((r) => {
      const o = overrides[r.id];
      if (!o || !DECISIONS.has(o) || TAMPER_IDS.has(r.id)) return r;
      return { ...r, decision: o };
    })
    .filter((r) => r.decision !== "allow");
}

const SEARCH_COMMANDS =
  /^(?:rg|grep|egrep|fgrep|findstr|Select-String|sls|ag|ack|echo|printf|Write-Host|Write-Output|git\s+(?:grep|log|show|diff|blame))\b/i;

/**
 * True when every segment only searches or prints text (e.g. `rg "DROP TABLE" migrations`),
 * so dangerous-looking patterns are arguments, not actions.
 */
export function isTextOnly(command: string): boolean {
  if (/>|\btee\b|`|\$\(/.test(command)) return false;
  const segments = command
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.length > 0 && segments.every((s) => SEARCH_COMMANDS.test(s.replace(/^&\s*/, "")));
}

const MESSAGE_ARG =
  /(\s(?:-m|--message|--title|--body|--notes|--subject))(=|\s+)("(?:[^"\\]|\\.)*"|'[^']*')/g;
const GUARD_PATHS_RE = re(GUARD_PATHS);
const PRIVILEGED_ENV_RE = /\b(?:OPS_ALLOW_PRIVILEGED|OPS_CONFIG)\b/i;
const EXECUTABLE_WRITE_TARGET_RE =
  /(?:^|[\s"'\\/])\.git[\\/]hooks\b|\.(?:ps1|psm1|psd1|bat|cmd|sh|bash|zsh|ksh|sql)(?:['"\s;|&)]|$)/i;

function isSafeInertWriteTarget(clause: string): boolean {
  return (
    !GUARD_PATHS_RE.test(clause) &&
    !PRIVILEGED_ENV_RE.test(clause) &&
    !EXECUTABLE_WRITE_TARGET_RE.test(clause)
  );
}

function isSafeInertLiteralBody(literal: string): boolean {
  if (GUARD_PATHS_RE.test(literal) || PRIVILEGED_ENV_RE.test(literal)) return false;
  if (literal.startsWith('@"') || literal.startsWith('"')) {
    return !literal.includes("$(") && !literal.includes("`");
  }
  return true;
}

/**
 * Blank inert literal bodies written directly to non-executable files via PowerShell
 * `Set-Content` / `Add-Content` / `Out-File` / `[IO.File]::WriteAllText` or quoted POSIX
 * `cat <<'EOF' > file` heredocs, so documentation prose and code examples inside files
 * (such as `README.md`) are not misclassified as executed shell commands.
 * Secret scanning runs on the raw command before `normalizeCommand`, and tamper/script targets
 * are never blanked.
 */
function blankInertFileWriteLiterals(raw: string): string {
  let out = raw;

  // 1. Variable assigned a PowerShell here-string (`$doc = @'...'@`) consumed exclusively by safe file writes.
  out = out.replace(
    /(^[ \t]*\$([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*)(@'\r?\n[\s\S]*?\r?\n'@|@"\r?\n[\s\S]*?\r?\n"@)(?=[ \t]*(?:\r?\n|;|$))/gm,
    (full, prefix: string, varName: string, body: string, offset: number) => {
      if (!isSafeInertLiteralBody(body)) return full;
      const rest = `${out.slice(0, offset)}${out.slice(offset + full.length)}`;
      const varRef = new RegExp(`\\$(?:${varName}|\\{${varName}\\})(?![A-Za-z0-9_])`, "i");
      if (!varRef.test(rest)) return full;
      const clauses = rest
        .split(/\r?\n|;|&&|\|\|/)
        .map((c) => c.trim())
        .filter((c) => c.length > 0 && varRef.test(c));
      const safeVarWrite = new RegExp(
        `^(?:\\$(?:${varName}|\\{${varName}\\})\\s*\\|\\s*(?:Set-Content|Add-Content|Out-File)\\b[^|]*(?:\\|\\s*Out-Null\\b\\s*)?|(?:Set-Content|Add-Content)\\b[^|]*\\s-Value\\s+\\$(?:${varName}|\\{${varName}\\})\\b[^|]*|\\[(?:System\\.)?IO\\.File\\]::WriteAllText\\s*\\([^)]*\\$(?:${varName}|\\{${varName}\\})[^)]*\\))$`,
        "i",
      );
      if (
        clauses.length === 0 ||
        !clauses.every((c) => safeVarWrite.test(c) && isSafeInertWriteTarget(c))
      ) {
        return full;
      }
      return `${prefix}""`;
    },
  );

  // 2. PowerShell here-string piped directly to Set-Content / Add-Content / Out-File.
  out = out.replace(
    /(@'\r?\n[\s\S]*?\r?\n'@|@"\r?\n[\s\S]*?\r?\n"@)([ \t]*\|[ \t]*(?:Set-Content|Add-Content|Out-File)\b[^\r\n;|&]*(?:[ \t]*\|[ \t]*Out-Null\b[^\r\n;|&]*)?)(?=[ \t]*(?:\r?\n|;|&&|\|\||$))/gi,
    (full, body: string, writeClause: string) =>
      isSafeInertLiteralBody(body) && isSafeInertWriteTarget(writeClause)
        ? `""${writeClause}`
        : full,
  );

  // 3. Set-Content / Add-Content with a here-string `-Value` (or positional here-string).
  out = out.replace(
    /(\b(?:Set-Content|Add-Content)\b[^\r\n;|&]*?\s(?:-Value\s+)?)(@'\r?\n[\s\S]*?\r?\n'@|@"\r?\n[\s\S]*?\r?\n"@)([^\r\n;|&]*)(?=[ \t]*(?:\r?\n|;|&&|\|\||$))/gi,
    (full, prefix: string, body: string, suffix: string) =>
      isSafeInertLiteralBody(body) && isSafeInertWriteTarget(`${prefix} ${suffix}`)
        ? `${prefix}""${suffix}`
        : full,
  );

  // 4. [IO.File]::WriteAllText / [System.IO.File]::WriteAllText with a here-string body.
  out = out.replace(
    /(\[(?:System\.)?IO\.File\]::WriteAllText\s*\([^\r\n,]+,\s*)(@'\r?\n[\s\S]*?\r?\n'@|@"\r?\n[\s\S]*?\r?\n"@)(\s*(?:,[^\r\n)]+)?\))/gi,
    (full, prefix: string, body: string, suffix: string) =>
      isSafeInertLiteralBody(body) && isSafeInertWriteTarget(`${prefix} ${suffix}`)
        ? `${prefix}""${suffix}`
        : full,
  );

  // 5. Set-Content / Add-Content single-line quoted `-Value`.
  out = out.replace(
    /(\b(?:Set-Content|Add-Content)\b[^;&|\r\n]*?\s-Value\s+)('[^']*'|"(?:[^"\\$`]|\\.)*")([^;&|\r\n]*)/gi,
    (full, prefix: string, body: string, suffix: string) =>
      isSafeInertLiteralBody(body) && isSafeInertWriteTarget(`${prefix} ${suffix}`)
        ? `${prefix}""${suffix}`
        : full,
  );

  // 6. Quoted POSIX `cat <<'EOF' > file` / `cat > file <<'EOF'` heredoc without piping.
  out = out.replace(
    /(\bcat\b[^\r\n;|&]*?<<-?[ \t]*['"]([A-Za-z_][A-Za-z0-9_]*)['"][^\r\n;|&]*)\r?\n([\s\S]*?)\r?\n\2(?=[ \t]*(?:\r?\n|;|&&|\|\||$))/g,
    (full, header: string, _tag: string, body: string) =>
      header.includes(">") && isSafeInertLiteralBody(body) && isSafeInertWriteTarget(header)
        ? `${header} ""`
        : full,
  );

  return out;
}

/**
 * Prepare a command for matching: inert file-write bodies and free-text message arguments
 * (`git commit -m "drop user table"`) are blanked out, and newlines become separators so
 * command-position anchors work.
 */
export function normalizeCommand(command: string | undefined): string {
  const sanitized = blankInertFileWriteLiterals(command ?? "");
  const normalized = sanitized.replace(/\r?\n/g, " ; ").replace(MESSAGE_ARG, '$1$2""');
  return resolveGitBranchVars(normalized);
}

/** MCP tools that execute commands or SQL (run_command, execute_sql, query, ...). Their string inputs get the shell rules. */
export const EXEC_TOOL =
  /(?:^|[_-])(?:sql|query|queries|exec|execute|statement|command|commands|shell|bash|terminal|script|run|migrat\w*)(?:[_-]|$)/i;

/** Every string value in an MCP tool input, joined so each is matched like a separate command. */
export function inputStrings(input: unknown): string {
  const out: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(input);
  return out.join(" ; ");
}
