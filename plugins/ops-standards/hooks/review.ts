import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig, reviewDir } from "../lib/core/config.ts";
import { type HookHandler, hashPrompt, runHook } from "../lib/core/hook-runtime.ts";
import {
  displayPath,
  LENSES,
  REVIEW_MARKER,
  recordEdit,
  recordPrompt,
  requestReview,
  reviewEnabled,
} from "../lib/core/review.ts";
import { lineOf, type ReviewHint } from "../lib/core/review-scan.ts";
import type { CanonicalHookEvent, CanonicalHookInput, Config } from "../lib/core/types.ts";

const WORKFLOW_RE = /(^|\/)\.github\/workflows\/[^/]+\.ya?ml(?:\.jinja)?$/i;
const NEVER_REVIEW_RE =
  /(^|\/)(node_modules|dist|build|out|target|vendor|\.venv|\.git|coverage|\.next)\/|(^|\/)lib\/core\/|\.(lock|min\.js|map|snap)$|(^|\/)(pnpm-lock\.yaml|package-lock\.json|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum)$/i;

const CORE_INLINE_RUNTIME_MATRIX_RE =
  /^\s*(?:python|node|java|go|ruby|dotnet)(?:[-_]version)?\s*:\s*\[\s*[^,\]#]+,\s*[^,\]\s#]/i;
const EXTRA_INLINE_MATRIX_RE =
  /^\s*(?:os|runner|rust|php|elixir|bun|deno)(?:[-_]version)?\s*:\s*\[\s*[^,\]#]+,\s*[^,\]\s#]/i;
const ANY_INLINE_MATRIX_RE =
  /^\s*(?:python|node|java|go|ruby|dotnet|rust|php|elixir|bun|deno|os|runner)(?:[-_]version)?\s*:\s*\[\s*[^,\]#]+,\s*[^,\]\s#]/i;
const BLOCK_MATRIX_AXIS_RE =
  /^(\s*)(?:python|node|java|go|ruby|dotnet|rust|php|elixir|bun|deno|os|runner|include)(?:[-_]version)?\s*:\s*(?:#.*)?$/i;
const STATIC_CHECK_CMD_RE =
  /\b(?:ruff\s+(?:check|format)|black\b[^\n]*--check|isort\b[^\n]*--check|flake8|mypy|pyright|basedpyright|biome\s+(?:ci|check|lint|format)|eslint|prettier\b[^\n]*(?:--check|-c)|tsc\b[^\n]*--noEmit|(?:pnpm|npm|yarn|bun)\s+(?:run\s+)?(?:lint|format(?::check)?|typecheck|schema:check|check:schema))\b|\bschema\b[^\n]*\b(?:check|validate|lint|verify)\b/i;

const MATRIX_MESSAGE =
  "Check simplicity against deployed and supported runtimes/OSes. Single-runtime deployed apps should target their production runtime; keep multi-version or multi-OS matrices only for supported compatibility contracts (such as published libraries or cross-platform CLIs).";
const REPEATED_CHECKS_MESSAGE =
  "Version-independent lint, format, schema or typecheck step runs across every matrix leg; run static checks once in a single job and reserve the matrix for runtime compatibility tests.";

const MAX_SCAN_FILE_BYTES = 512 * 1024;
const GIT_TIMEOUT_MS = 2500;
const GIT_REPO_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_INDEX_FILE",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

interface JobBlock {
  startLine: number;
  lines: string[];
}

function countBlockSequenceItems(lines: readonly string[], headerIdx: number): number {
  const header = lines[headerIdx] ?? "";
  const match = BLOCK_MATRIX_AXIS_RE.exec(header);
  if (!match) return 0;
  const keyIndent = (match[1] ?? "").length;
  let count = 0;
  let itemIndent: number | undefined;
  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent < keyIndent) break;
    const isItem = /^-\s+\S/.test(trimmed);
    if (isItem && (itemIndent === undefined || indent === itemIndent)) {
      itemIndent = indent;
      count += 1;
      continue;
    }
    if (itemIndent !== undefined && indent > itemIndent) {
      continue;
    }
    break;
  }
  return count;
}

function splitWorkflowJobBlocks(lines: readonly string[]): JobBlock[] {
  let jobsHeaderIdx = -1;
  let jobsIndent = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const m = /^(\s*)jobs\s*:\s*(?:#.*)?$/.exec(line);
    if (m) {
      jobsHeaderIdx = i;
      jobsIndent = (m[1] ?? "").length;
      break;
    }
  }
  if (jobsHeaderIdx < 0) {
    return [{ startLine: 1, lines: [...lines] }];
  }

  const blocks: JobBlock[] = [];
  let jobIndent: number | undefined;
  let currentStart = -1;
  let currentLines: string[] = [];

  const flush = (): void => {
    if (currentStart >= 0 && currentLines.length > 0) {
      blocks.push({ startLine: currentStart + 1, lines: currentLines });
    }
    currentStart = -1;
    currentLines = [];
  };

  for (let i = jobsHeaderIdx + 1; i < lines.length; i += 1) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      if (currentStart >= 0) currentLines.push(raw);
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    if (indent <= jobsIndent) {
      flush();
      break;
    }
    if (jobIndent === undefined && /^[A-Za-z0-9_-]+\s*:\s*(?:#.*)?$/.test(trimmed)) {
      jobIndent = indent;
    }
    if (jobIndent !== undefined && indent === jobIndent && /^[A-Za-z0-9_-]+\s*:/.test(trimmed)) {
      flush();
      currentStart = i;
      currentLines = [raw];
      continue;
    }
    if (currentStart >= 0) currentLines.push(raw);
  }
  flush();
  return blocks.length > 0 ? blocks : [{ startLine: 1, lines: [...lines] }];
}

function blockHasMultiEntryMatrix(lines: readonly string[]): boolean {
  let seenMatrixKey = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^\s*matrix\s*:\s*(?:#.*)?$/i.test(line)) seenMatrixKey = true;
    if (ANY_INLINE_MATRIX_RE.test(line)) return true;
    if (
      seenMatrixKey &&
      BLOCK_MATRIX_AXIS_RE.test(line) &&
      countBlockSequenceItems(lines, i) >= 2
    ) {
      return true;
    }
  }
  return false;
}

function findRepeatedMatrixCheckLines(block: JobBlock): number[] {
  if (!blockHasMultiEntryMatrix(block.lines)) return [];
  const hits: number[] = [];
  let stepIndent: number | undefined;
  let stepGuardedByMatrixIf = false;
  let inRunBlockIndent: number | undefined;

  for (let i = 0; i < block.lines.length; i += 1) {
    const raw = block.lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = raw.length - raw.trimStart().length;

    if (inRunBlockIndent !== undefined && indent <= inRunBlockIndent) {
      inRunBlockIndent = undefined;
    }

    const stepItemMatch = /^(\s*)-\s+(.*)$/.exec(raw);
    if (stepItemMatch) {
      const lead = (stepItemMatch[1] ?? "").length;
      const afterDash = (stepItemMatch[2] ?? "").trim();
      if (
        /^(?:name|uses|run|if|id|env|working-directory|shell|continue-on-error|timeout-minutes)\s*:/i.test(
          afterDash,
        ) &&
        (stepIndent === undefined || lead <= stepIndent)
      ) {
        stepIndent = lead;
        stepGuardedByMatrixIf = /^if\s*:.*\bmatrix\./i.test(afterDash);
        inRunBlockIndent = undefined;
        const inlineRun = /^run\s*:\s*(.+)$/i.exec(afterDash);
        if (inlineRun?.[1]) {
          const val = inlineRun[1].trim();
          if (/^[|>][-+]?$/.test(val)) {
            inRunBlockIndent = lead;
          } else if (!stepGuardedByMatrixIf && STATIC_CHECK_CMD_RE.test(val)) {
            hits.push(block.startLine + i);
          }
        }
        continue;
      }
    }

    if (stepIndent !== undefined && indent > stepIndent) {
      if (/^if\s*:.*\bmatrix\./i.test(trimmed)) {
        stepGuardedByMatrixIf = true;
        continue;
      }
      const runProp = /^run\s*:\s*(.*)$/i.exec(trimmed);
      if (runProp) {
        const val = (runProp[1] ?? "").trim();
        if (!val || /^[|>][-+]?$/.test(val)) {
          inRunBlockIndent = indent;
        } else if (!stepGuardedByMatrixIf && STATIC_CHECK_CMD_RE.test(val)) {
          hits.push(block.startLine + i);
        }
        continue;
      }
    }

    if (
      inRunBlockIndent !== undefined &&
      !stepGuardedByMatrixIf &&
      STATIC_CHECK_CMD_RE.test(trimmed)
    ) {
      hits.push(block.startLine + i);
    }
  }
  return hits;
}

/**
 * Additional `ops-standards` simplicity hints for GitHub Actions workflows:
 * - multi-OS and YAML block-sequence runtime matrices not covered by single-line inline matching;
 * - version-independent lint, format, schema, and typecheck steps repeated across matrix legs.
 */
export function scanStandardsWorkflowSimplicity(
  relPath: string,
  edits: readonly { newString?: string | undefined }[],
  fullText?: string | undefined,
): ReviewHint[] {
  const normalizedPath = relPath.replaceAll("\\", "/");
  if (!WORKFLOW_RE.test(normalizedPath)) return [];

  const hints: ReviewHint[] = [];
  const seen = new Set<string>();
  const pushHint = (rule: string, message: string, line: number | undefined): void => {
    const key = `${rule}:${line ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    hints.push({ rule, message, line });
  };

  const addedLineNumbers = new Set<number>();
  for (const edit of edits) {
    const added = edit.newString ?? "";
    if (!added.trim()) continue;
    const baseLine = lineOf(fullText, added);
    const editLines = added.split(/\r?\n/);
    editLines.forEach((text, idx) => {
      const lineNum = baseLine === undefined ? undefined : baseLine + idx;
      if (lineNum !== undefined) addedLineNumbers.add(lineNum);
      if (EXTRA_INLINE_MATRIX_RE.test(text) && !CORE_INLINE_RUNTIME_MATRIX_RE.test(text)) {
        pushHint("standards/runtime-matrix", MATRIX_MESSAGE, lineNum);
      }
    });

    if (!fullText) {
      let seenMatrix = false;
      for (let i = 0; i < editLines.length; i += 1) {
        const lineText = editLines[i] ?? "";
        if (/^\s*matrix\s*:\s*(?:#.*)?$/i.test(lineText)) seenMatrix = true;
        if (
          seenMatrix &&
          BLOCK_MATRIX_AXIS_RE.test(lineText) &&
          countBlockSequenceItems(editLines, i) >= 2
        ) {
          pushHint("standards/runtime-matrix", MATRIX_MESSAGE, undefined);
        }
      }
      for (const block of splitWorkflowJobBlocks(editLines)) {
        for (const hitLine of findRepeatedMatrixCheckLines(block)) {
          void hitLine;
          pushHint("standards/matrix-repeated-checks", REPEATED_CHECKS_MESSAGE, undefined);
        }
      }
    }
  }

  if (fullText) {
    const fullLines = fullText.split(/\r?\n/);
    const filterByAdded = addedLineNumbers.size > 0;
    let seenMatrix = false;
    for (let i = 0; i < fullLines.length; i += 1) {
      const lineText = fullLines[i] ?? "";
      if (/^\s*matrix\s*:\s*(?:#.*)?$/i.test(lineText)) seenMatrix = true;
      if (
        seenMatrix &&
        BLOCK_MATRIX_AXIS_RE.test(lineText) &&
        countBlockSequenceItems(fullLines, i) >= 2
      ) {
        const count = countBlockSequenceItems(fullLines, i);
        const axisLine = i + 1;
        let touchesAdded = !filterByAdded || addedLineNumbers.has(axisLine);
        if (!touchesAdded) {
          for (let k = 1; k <= count + 2; k += 1) {
            if (addedLineNumbers.has(axisLine + k)) {
              touchesAdded = true;
              break;
            }
          }
        }
        if (touchesAdded) {
          pushHint("standards/runtime-matrix", MATRIX_MESSAGE, axisLine);
        }
      }
    }
    for (const block of splitWorkflowJobBlocks(fullLines)) {
      for (const hitLine of findRepeatedMatrixCheckLines(block)) {
        if (!filterByAdded || addedLineNumbers.has(hitLine)) {
          pushHint("standards/matrix-repeated-checks", REPEATED_CHECKS_MESSAGE, hitLine);
        }
      }
    }
  }

  return hints;
}

function safeConversationKey(conversationId: string): string {
  return conversationId.replace(/[^\w.-]/g, "_");
}

function reviewLogPath(conversationId: string): string {
  return join(reviewDir(), `${safeConversationKey(conversationId)}.jsonl`);
}

function turnStatePath(conversationId: string): string {
  return join(reviewDir(), `${safeConversationKey(conversationId)}.standards-state.json`);
}

function appendExtraHints(conversationId: string, file: string, hints: ReviewHint[]): void {
  if (hints.length === 0) return;
  mkdirSync(reviewDir(), { recursive: true });
  const event = {
    t: "edit" as const,
    at: Date.now(),
    lens: "standards" as const,
    file,
    lines: 0,
    hints,
  };
  appendFileSync(reviewLogPath(conversationId), `${JSON.stringify(event)}\n`);
}

interface WorktreeBaseline {
  head: string | null;
  dirtyHashes: Record<string, string>;
}

interface StandardsTurnState {
  promptHash: string;
  commonDirs: string[];
  worktrees: Record<string, WorktreeBaseline>;
  recordedHashes: Record<string, string>;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of GIT_REPO_ENV_VARS) delete env[key];
  return env;
}

function runGit(cwd: string, args: string[]): { ok: boolean; stdout: string } {
  const res = spawnSync("git", args, {
    cwd,
    env: cleanGitEnv(),
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
  });
  return { ok: res.status === 0, stdout: res.stdout ?? "" };
}

function canonicalFsPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function normPathKey(p: string): string {
  const full = canonicalFsPath(p).replaceAll("\\", "/");
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function fileContentHash(absPath: string): string | null {
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size > MAX_SCAN_FILE_BYTES) return null;
    const buf = readFileSync(absPath);
    return createHash("sha256").update(buf).digest("hex");
  } catch {
    return null;
  }
}

function gitCommonDir(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const res = runGit(dir, ["rev-parse", "--git-common-dir"]);
  if (!res.ok) return null;
  const trimmed = res.stdout.trim();
  if (!trimmed) return null;
  return canonicalFsPath(resolve(dir, trimmed));
}

function listWorktrees(dir: string): string[] {
  const res = runGit(dir, ["worktree", "list", "--porcelain"]);
  if (!res.ok) return [];
  const out: string[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.startsWith("worktree ")) continue;
    const wtPath = line.slice("worktree ".length).trim();
    if (wtPath && existsSync(wtPath)) {
      out.push(canonicalFsPath(wtPath));
    }
  }
  return out;
}

function gitHead(wt: string): string | null {
  const res = runGit(wt, ["rev-parse", "--verify", "HEAD"]);
  const sha = res.ok ? res.stdout.trim() : "";
  return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
}

function gitInitialWorktreeHead(wt: string): string | null {
  const res = runGit(wt, ["reflog", "show", "HEAD", "--format=%H", "-n", "64"]);
  if (res.ok) {
    const shas = res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /^[0-9a-f]{40}$/i.test(s));
    if (shas.length > 0) return shas[shas.length - 1] ?? null;
  }
  return gitHead(wt);
}

function gitDirtyRelPaths(wt: string): string[] {
  const res = runGit(wt, ["status", "--porcelain=v1", "-z", "-uall"]);
  if (!res.ok || !res.stdout) return [];
  const parts = res.stdout.split("\0");
  const files: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i] ?? "";
    if (entry.length < 4) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const rel = entry.slice(3);
    if (x === "R" || x === "C") {
      // In `-z` porcelain v1, rename/copy emits `XY new_path\0old_path\0`.
      i += 1;
    }
    if (x === "D" || y === "D") continue;
    if (rel) files.push(rel.replaceAll("\\", "/"));
  }
  return files;
}

function gitCommittedRelPaths(wt: string, baseHead: string, currentHead: string): string[] {
  if (baseHead === currentHead) return [];
  const res = runGit(wt, ["diff", "--name-status", "-z", `${baseHead}..${currentHead}`]);
  if (!res.ok || !res.stdout) return [];
  const tokens = res.stdout.split("\0").filter((t) => t.length > 0);
  const files: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i] ?? "";
    if (status.startsWith("R") || status.startsWith("C")) {
      const nextPath = tokens[i + 2];
      if (nextPath) files.push(nextPath.replaceAll("\\", "/"));
      i += 2;
    } else if (status.startsWith("D")) {
      i += 1;
    } else {
      const rel = tokens[i + 1];
      if (rel) files.push(rel.replaceAll("\\", "/"));
      i += 1;
    }
  }
  return files;
}

function snapshotDirtyHashes(wt: string): Record<string, string> {
  const dirtyHashes: Record<string, string> = {};
  for (const rel of gitDirtyRelPaths(wt)) {
    if (NEVER_REVIEW_RE.test(rel) || !LENSES.standards.relevant(rel)) continue;
    const hash = fileContentHash(join(wt, rel));
    if (hash) dirtyHashes[rel] = hash;
  }
  return dirtyHashes;
}

function readTurnState(conversationId: string): StandardsTurnState | null {
  const path = turnStatePath(conversationId);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as StandardsTurnState;
  } catch {
    return null;
  }
}

function writeTurnState(conversationId: string, state: StandardsTurnState): void {
  mkdirSync(reviewDir(), { recursive: true });
  const target = turnStatePath(conversationId);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(state), "utf8");
  renameSync(tmp, target);
}

function baseWorkspaceDirs(payload: CanonicalHookInput): string[] {
  const candidates = [...(payload.workspaceRoots ?? []), ...(payload.cwd ? [payload.cwd] : [])];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    if (!raw || !existsSync(raw)) continue;
    const dir = statSync(raw).isDirectory() ? canonicalFsPath(raw) : canonicalFsPath(dirname(raw));
    const key = normPathKey(dir);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(dir);
    }
  }
  return out;
}

function expandEnvPathToken(raw: string): string {
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  return trimmed
    .replace(/^~(?=$|[\\/])/, () => homedir())
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gi, (_m, k: string) => process.env[k] ?? "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_m, k: string) => process.env[k] ?? "")
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, k: string) => process.env[k] ?? "")
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_m, k: string) => process.env[k] ?? "");
}

function candidateDirsFromCommand(
  command: string | undefined,
  baseDir: string | undefined,
): string[] {
  if (!command) return [];
  const dirs: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (rawToken: string): void => {
    const expanded = expandEnvPathToken(rawToken);
    if (!expanded || /[$%`*]/.test(expanded)) return;
    const resolved = isAbsolute(expanded)
      ? expanded
      : baseDir
        ? resolve(baseDir, expanded)
        : undefined;
    if (!resolved || !existsSync(resolved)) return;
    try {
      const st = statSync(resolved);
      const dir = st.isDirectory() ? canonicalFsPath(resolved) : canonicalFsPath(dirname(resolved));
      const key = normPathKey(dir);
      if (!seen.has(key)) {
        seen.add(key);
        dirs.push(dir);
      }
    } catch {
      // Ignore transient path errors.
    }
  };

  for (const match of command.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+)/g)) {
    const token = match[1] ?? match[2] ?? match[3] ?? "";
    if (!token || token.startsWith("-")) continue;
    if (isAbsolute(token) || /^[~.$%]/.test(token) || /[\\/]/.test(token)) {
      addCandidate(token);
    }
  }
  return dirs;
}

function captureTurnBaseline(payload: CanonicalHookInput): StandardsTurnState {
  const commonDirs: string[] = [];
  const seenCommon = new Set<string>();
  const worktrees: Record<string, WorktreeBaseline> = {};

  for (const dir of baseWorkspaceDirs(payload)) {
    const common = gitCommonDir(dir);
    if (!common) continue;
    const commonKey = normPathKey(common);
    if (!seenCommon.has(commonKey)) {
      seenCommon.add(commonKey);
      commonDirs.push(common);
    }
    for (const wt of listWorktrees(dir)) {
      const wtKey = normPathKey(wt);
      if (worktrees[wtKey]) continue;
      worktrees[wtKey] = {
        head: gitHead(wt),
        dirtyHashes: snapshotDirtyHashes(wt),
      };
    }
  }

  return {
    promptHash: hashPrompt(payload.prompt),
    commonDirs,
    worktrees,
    recordedHashes: {},
  };
}

function parseUnifiedDiffHunks(diffOutput: string): { oldString: string; newString: string }[] {
  const hunks: { oldString: string; newString: string }[] = [];
  let inHunk = false;
  let oldLines: string[] = [];
  let newLines: string[] = [];

  const flush = (): void => {
    if (inHunk && (oldLines.length > 0 || newLines.length > 0)) {
      hunks.push({ oldString: oldLines.join("\n"), newString: newLines.join("\n") });
    }
    oldLines = [];
    newLines = [];
  };

  for (const line of diffOutput.split(/\r?\n/)) {
    if (line.startsWith("@@ ")) {
      flush();
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("\\ No newline at end of file")) continue;
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      newLines.push(line.slice(1));
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      oldLines.push(line.slice(1));
    }
  }
  flush();
  return hunks;
}

function extractWorktreeFileEdits(
  wt: string,
  baseHead: string | null,
  relPath: string,
  fullText: string,
): { oldString: string; newString: string }[] {
  if (baseHead) {
    const existsInBase = runGit(wt, ["cat-file", "-e", `${baseHead}:${relPath}`]).ok;
    if (existsInBase) {
      const diff = runGit(wt, [
        "diff",
        "-U0",
        "--no-color",
        "--no-ext-diff",
        baseHead,
        "--",
        relPath,
      ]);
      if (diff.ok) {
        const hunks = parseUnifiedDiffHunks(diff.stdout);
        if (hunks.length > 0) return hunks;
      }
    }
  }
  return [{ oldString: "", newString: fullText }];
}

function effectiveRootsForWorktreeFile(
  absPath: string,
  relPath: string,
  wt: string,
  payload: CanonicalHookInput,
): string[] {
  const baseRoots =
    payload.workspaceRoots && payload.workspaceRoots.length > 0
      ? payload.workspaceRoots
      : payload.cwd
        ? [payload.cwd]
        : [wt];
  const shown = displayPath(absPath, baseRoots);
  // If an external temp worktree path contains a directory segment like `build/` or `target/`,
  // include `wt` so `recordEdit`'s `NEVER` filter evaluates the repository-relative path.
  if (NEVER_REVIEW_RE.test(shown) && !NEVER_REVIEW_RE.test(relPath)) {
    return [wt, ...baseRoots];
  }
  return baseRoots;
}

/**
 * Reconcile shell-written and committed changes across the workspace git repository and
 * all linked worktrees (`git worktree list`), feeding newly modified files into `recordEdit`.
 */
export function reconcileStandardsGitChanges(
  payload: CanonicalHookInput,
  cfg: Config,
  extraCommand?: string,
): void {
  if (!payload.conversationId || !reviewEnabled("standards", cfg)) return;
  const baseDir = payload.cwd ?? payload.workspaceRoots?.[0];
  let state = readTurnState(payload.conversationId);
  const hadState = state !== null;
  if (!state) {
    state = {
      promptHash: "",
      commonDirs: [],
      worktrees: {},
      recordedHashes: {},
    };
  }

  const probeDirs = [
    ...baseWorkspaceDirs(payload),
    ...candidateDirsFromCommand(extraCommand ?? payload.command, baseDir),
  ];

  const repoQueryDirs: string[] = [...state.commonDirs];
  const seenCommon = new Set(state.commonDirs.map(normPathKey));
  for (const dir of probeDirs) {
    const common = gitCommonDir(dir);
    if (!common) continue;
    const key = normPathKey(common);
    if (!seenCommon.has(key)) {
      seenCommon.add(key);
      state.commonDirs.push(common);
    }
    repoQueryDirs.push(dir);
  }

  const allWorktrees: string[] = [];
  const seenWt = new Set<string>();
  for (const qDir of repoQueryDirs) {
    for (const wt of listWorktrees(qDir)) {
      const wtKey = normPathKey(wt);
      if (!seenWt.has(wtKey)) {
        seenWt.add(wtKey);
        allWorktrees.push(wt);
      }
    }
  }

  let stateMutated = !hadState && state.commonDirs.length > 0;

  for (const wt of allWorktrees) {
    const wtKey = normPathKey(wt);
    const currentHead = gitHead(wt);
    let baseline = state.worktrees[wtKey];
    if (!baseline) {
      baseline = {
        head: gitInitialWorktreeHead(wt),
        dirtyHashes: {},
      };
      state.worktrees[wtKey] = baseline;
      stateMutated = true;
    }

    const candidateRelPaths = new Set<string>();
    if (baseline.head && currentHead && baseline.head !== currentHead) {
      for (const rel of gitCommittedRelPaths(wt, baseline.head, currentHead)) {
        candidateRelPaths.add(rel);
      }
    }
    for (const rel of gitDirtyRelPaths(wt)) {
      candidateRelPaths.add(rel);
    }

    for (const relPath of candidateRelPaths) {
      if (NEVER_REVIEW_RE.test(relPath) || !LENSES.standards.relevant(relPath)) continue;
      const absPath = join(wt, relPath);
      const curHash = fileContentHash(absPath);
      if (!curHash) continue;

      const absKey = normPathKey(absPath);
      if (state.recordedHashes[absKey] === curHash) continue;
      if (baseline.dirtyHashes[relPath] === curHash) continue;

      let fullText: string;
      try {
        fullText = readFileSync(absPath, "utf8");
      } catch {
        continue;
      }

      const edits = extractWorktreeFileEdits(wt, baseline.head, relPath, fullText);
      const roots = effectiveRootsForWorktreeFile(absPath, relPath, wt, payload);
      recordEdit(
        {
          ...payload,
          event: "afterFileEdit",
          workspaceRoots: roots,
          filePath: absPath,
          edits,
        },
        "standards",
        cfg,
      );
      const shownFile = displayPath(absPath, roots);
      const extraHints = scanStandardsWorkflowSimplicity(relPath, edits, fullText);
      appendExtraHints(payload.conversationId, shownFile, extraHints);

      state.recordedHashes[absKey] = curHash;
      stateMutated = true;
    }
  }

  if (stateMutated) {
    writeTurnState(payload.conversationId, state);
  }
}

export function standardsReviewHooks(): Partial<Record<CanonicalHookEvent, HookHandler>> {
  return {
    beforePrompt(payload) {
      const cfg = loadConfig();
      if (payload.conversationId && reviewEnabled("standards", cfg)) {
        const isReview = (payload.prompt ?? "").trimStart().startsWith(REVIEW_MARKER);
        const existing = readTurnState(payload.conversationId);
        const isRepeatedAntigravityPrompt =
          payload.harness === "antigravity" &&
          existing !== null &&
          existing.promptHash === hashPrompt(payload.prompt);
        if (!isReview && (payload.loopCount ?? 0) === 0 && !isRepeatedAntigravityPrompt) {
          writeTurnState(payload.conversationId, captureTurnBaseline(payload));
        }
      }
      recordPrompt(payload, "standards", cfg);
      return { continue: true };
    },

    afterFileEdit(payload) {
      const cfg = loadConfig();
      recordEdit(payload, "standards", cfg);
      if (payload.conversationId && payload.filePath && reviewEnabled("standards", cfg)) {
        const roots =
          payload.workspaceRoots && payload.workspaceRoots.length > 0
            ? payload.workspaceRoots
            : payload.cwd
              ? [payload.cwd]
              : [];
        const file = displayPath(payload.filePath, roots);
        if (!NEVER_REVIEW_RE.test(file) && LENSES.standards.relevant(file)) {
          let fullText: string | undefined;
          try {
            fullText = readFileSync(payload.filePath, "utf8");
          } catch {
            fullText = undefined;
          }
          const extraHints = scanStandardsWorkflowSimplicity(file, payload.edits ?? [], fullText);
          appendExtraHints(payload.conversationId, file, extraHints);
        }
        const state = readTurnState(payload.conversationId);
        const hash = fileContentHash(payload.filePath);
        if (state && hash) {
          state.recordedHashes[normPathKey(payload.filePath)] = hash;
          writeTurnState(payload.conversationId, state);
        }
      }
      return {};
    },

    afterShell(payload) {
      const cfg = loadConfig();
      if ((payload.loopCount ?? 0) === 0) {
        reconcileStandardsGitChanges(payload, cfg, payload.command);
      }
      return {};
    },

    stop(payload) {
      const cfg = loadConfig();
      if (
        payload.conversationId &&
        (payload.status === undefined || payload.status === "completed") &&
        !payload.error &&
        !payload.continuationActive &&
        (payload.loopCount ?? 0) === 0
      ) {
        reconcileStandardsGitChanges(payload, cfg);
      }
      return requestReview(payload, cfg);
    },
  };
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  await runHook(standardsReviewHooks());
}
