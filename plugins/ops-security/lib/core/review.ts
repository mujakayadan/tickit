// GENERATED from packages/core/review.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadConfig, reviewDir } from "./config.ts";
import { type HookHandler, hashPrompt, isMidTurnPrompt } from "./hook-runtime.ts";
import { localIdentity } from "./identity.ts";
import { referenceHints, removedIdentifiers, staleMentions } from "./review-docs.ts";
import { DOC, HISTORY_FILE, lineOf, type ReviewHint, scanEdit } from "./review-scan.ts";
import type {
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
  Config,
  ReviewLensId,
} from "./types.ts";

/** Prefix of every automatic review request; prompts starting with it are not user turns. */
export const REVIEW_MARKER = "[ops-review]";

export interface ReviewLens {
  id: ReviewLensId;
  title: string;
  plugin: string;
  skill: string;
  agent: string;
  focus: string;
  relevant(path: string): boolean;
}

const CODE =
  /\.(c|cc|cpp|cs|go|java|js|jsx|kt|kts|mjs|cjs|php|py|rb|rs|scala|swift|sql|ts|tsx|vue|svelte)$/i;
const INFRA =
  /(^|\/)(Dockerfile[^/]*|Containerfile|Jenkinsfile|Makefile)$|\.(tf|hcl|sh|bash|zsh|ps1|ya?ml|toml|gradle|xml|ini|conf|properties)$|(^|\/)(package|composer|tsconfig|deno)\.json$/i;
const TEST =
  /(^|\/)(tests?|__tests__|spec|e2e|fixtures?)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$/i;
const NEVER =
  /(^|\/)(node_modules|dist|build|out|target|vendor|\.venv|\.git|coverage|\.next)\/|(^|\/)lib\/core\/|\.(lock|min\.js|map|snap)$|(^|\/)(pnpm-lock\.yaml|package-lock\.json|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum)$/i;

export const LENSES: Record<ReviewLensId, ReviewLens> = {
  performance: {
    id: "performance",
    title: "Performance",
    plugin: "ops-performance",
    skill: "performance-review",
    agent: "performance-reviewer",
    focus:
      "algorithmic complexity and hot paths, N+1 and unbounded queries, blocking or sequential I/O, caching and memoization, memory growth and leaks, payload and bundle size, rendering work",
    relevant: (path) => CODE.test(path) && !TEST.test(path),
  },
  security: {
    id: "security",
    title: "Security",
    plugin: "ops-security",
    skill: "security-review",
    agent: "security-reviewer",
    focus:
      "injection (SQL, shell, template, path), authentication and authorization checks, secrets and sensitive data exposure, input validation and output encoding, SSRF and unsafe redirects, crypto and randomness, dependency and CI/CD supply chain, insecure defaults",
    relevant: (path) => CODE.test(path) || INFRA.test(path),
  },
  standards: {
    id: "standards",
    title: "Standards",
    plugin: "ops-standards",
    skill: "standards-review",
    agent: "standards-reviewer",
    focus:
      "simplicity: justify extra layers, dependencies, settings, runtime versions and CI jobs against current requirements. Check code and docs for current state only: no history or change narration in comments, docs or notes (git history is the record), no backward-compatibility shims, legacy, dead or commented-out code, no leftover TODOs, debug code or unexplained suppressions; clear names, small focused units, no duplication, idioms consistent with the surrounding code",
    relevant: (path) =>
      (CODE.test(path) || INFRA.test(path) || DOC.test(path)) && !HISTORY_FILE.test(path),
  },
  docs: {
    id: "docs",
    title: "Docs",
    plugin: "ops-docs",
    skill: "docs-review",
    agent: "docs-reviewer",
    focus:
      "documentation that describes the changed code (READMEs, guides, skills, rules, config references, examples, API and CLI docs, code comments) must match it exactly as it is now: update stale names, options, paths, defaults, counts and examples, delete docs for removed behavior, and document new user-facing behavior",
    relevant: (path) =>
      (CODE.test(path) || INFRA.test(path) || DOC.test(path)) &&
      !TEST.test(path) &&
      !HISTORY_FILE.test(path),
  },
};

/**
 * Canonicalize a filesystem path via `realpathSync.native` so Windows 8.3 short names
 * (`RUNNER~1`) and OS symlinks (`/var` -> `/private/var`) resolve identically. When `target`
 * no longer exists on disk (e.g. a deleted file), canonicalize the nearest existing ancestor
 * and append the remaining segments, falling back to `resolve(target)`.
 */
export function canonicalPath(target: string): string {
  if (!target) return target;
  const abs = resolve(target);
  try {
    return realpathSync.native(abs);
  } catch {
    const missing: string[] = [];
    let cursor = abs;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return abs;
      missing.unshift(basename(cursor));
      cursor = parent;
      try {
        return join(realpathSync.native(cursor), ...missing);
      } catch {
        // Keep walking up until an existing ancestor directory resolves.
      }
    }
  }
}

function effectiveRoots(payload: CanonicalHookInput): string[] {
  return payload.workspaceRoots && payload.workspaceRoots.length > 0
    ? payload.workspaceRoots
    : payload.cwd
      ? [payload.cwd]
      : [];
}

/** Workspace root that contains `file`, or the file's directory when it is outside every root. */
function rootOf(file: string, roots: string[] = []): string {
  const canonicalFile = canonicalPath(file);
  for (const r of roots) {
    if (!r) continue;
    const canonicalRoot = canonicalPath(r);
    const rel = relative(canonicalRoot, canonicalFile);
    if (!rel.startsWith("..") && !isAbsolute(rel)) return canonicalRoot;
  }
  return dirname(canonicalFile);
}

function hintsFor(
  lens: ReviewLensId,
  file: string,
  payload: CanonicalHookInput,
  text: string | undefined,
): ReviewHint[] {
  const edits = payload.edits ?? [];
  switch (lens) {
    case "security":
    case "performance":
    case "standards":
      return scanEdit(lens, file, edits, text, lens === "standards" ? localIdentity() : undefined);
    case "docs": {
      const abs = payload.filePath ?? "";
      const root = rootOf(abs, effectiveRoots(payload));
      if (DOC.test(file)) {
        return edits.flatMap((e) => {
          const added = e.newString ?? "";
          return added.trim()
            ? referenceHints(abs, root, added.split(/\r?\n/), lineOf(text, added))
            : [];
        });
      }
      return staleMentions(root, removedIdentifiers(edits, text));
    }
    default: {
      const unhandled: never = lens;
      return unhandled;
    }
  }
}

interface EditEvent {
  t: "edit";
  at: number;
  lens: ReviewLensId;
  file: string;
  lines: number;
  hints: ReviewHint[];
}
interface RequestEvent {
  t: "request";
  at: number;
  promptSeq: number;
  loop: number;
  message: string;
}
type ReviewEvent =
  | { t: "prompt"; at: number; review: boolean; promptHash?: string }
  | EditEvent
  | RequestEvent
  | { t: "done"; at: number };

const isEdit = (e: ReviewEvent): e is EditEvent => e.t === "edit";
const isRequest = (e: ReviewEvent): e is RequestEvent => e.t === "request";

const DELEGATE_AT_FILES = 8;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function logPath(conversation: string): string {
  return join(reviewDir(), `${conversation.replace(/[^\w.-]/g, "_")}.jsonl`);
}

function append(conversation: string, event: ReviewEvent): void {
  mkdirSync(reviewDir(), { recursive: true });
  appendFileSync(logPath(conversation), `${JSON.stringify(event)}\n`);
}

function readEvents(conversation: string): ReviewEvent[] {
  const path = logPath(conversation);
  if (!existsSync(path)) return [];
  const events: ReviewEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as ReviewEvent);
    } catch {
      // A torn line from a concurrent append; the rest of the log is still usable.
    }
  }
  return events;
}

function pruneOldLogs(now: number): void {
  const dir = reviewDir();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > RETENTION_MS) rmSync(path, { force: true });
    } catch {
      // Another hook removed it first.
    }
  }
}

export function reviewEnabled(lens: ReviewLensId, cfg: Config): boolean {
  const env = process.env.OPS_REVIEW?.toLowerCase();
  if (env === "0" || env === "off" || env === "false") return false;
  return cfg.review.enabled && cfg.review.lenses[lens] !== false;
}

/** Workspace-relative, forward-slash path; absolute when outside every workspace root. */
export function displayPath(file: string, roots: string[] = []): string {
  const canonicalFile = canonicalPath(file);
  for (const root of roots) {
    if (!root) continue;
    const rel = relative(canonicalPath(root), canonicalFile);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel.replaceAll("\\", "/");
  }
  return file.replaceAll("\\", "/");
}

function ignored(path: string, cfg: Config): boolean {
  if (NEVER.test(path)) return true;
  return cfg.review.ignore.some((pattern) => {
    try {
      return new RegExp(pattern).test(path);
    } catch {
      return false;
    }
  });
}

function changedLines(edits: CanonicalHookInput["edits"] = []): number {
  return edits.reduce((n, e) => {
    const added = e.newString ? e.newString.split("\n").length : 0;
    const removed = e.oldString ? e.oldString.split("\n").length : 0;
    return n + Math.max(added, removed > 0 ? 1 : 0);
  }, 0);
}

function markTurnDone(conversation: string, events: readonly ReviewEvent[]): void {
  if (events.length === 0 || events.at(-1)?.t === "done") return;
  append(conversation, { t: "done", at: Date.now() });
}

export function recordPrompt(payload: CanonicalHookInput, lens: ReviewLensId, cfg: Config): void {
  if (!payload.conversationId || !reviewEnabled(lens, cfg)) return;
  const now = Date.now();
  pruneOldLogs(now);
  const review = (payload.prompt ?? "").trimStart().startsWith(REVIEW_MARKER);
  const events = readEvents(payload.conversationId);
  if (isMidTurnPrompt(events, payload, review)) return;
  append(payload.conversationId, {
    t: "prompt",
    at: now,
    review,
    promptHash: hashPrompt(payload.prompt),
  });
}

export function recordEdit(payload: CanonicalHookInput, lens: ReviewLensId, cfg: Config): void {
  if (!payload.conversationId || !payload.filePath || !reviewEnabled(lens, cfg)) return;
  const file = displayPath(payload.filePath, effectiveRoots(payload));
  if (ignored(file, cfg) || !LENSES[lens].relevant(file)) return;
  let text: string | undefined;
  try {
    text = readFileSync(payload.filePath, "utf8");
  } catch {
    text = undefined;
  }
  append(payload.conversationId, {
    t: "edit",
    at: Date.now(),
    lens,
    file,
    lines: changedLines(payload.edits),
    hints: hintsFor(lens, file, payload, text),
  });
}

interface LensChanges {
  lens: ReviewLens;
  files: string[];
  lines: number;
  hints: (ReviewHint & { file: string })[];
}

function collect(edits: EditEvent[], cfg: Config): LensChanges[] {
  const byLens = new Map<ReviewLensId, LensChanges>();
  for (const e of edits) {
    if (!reviewEnabled(e.lens, cfg)) continue;
    const entry = byLens.get(e.lens) ?? { lens: LENSES[e.lens], files: [], lines: 0, hints: [] };
    if (!entry.files.includes(e.file)) entry.files.push(e.file);
    entry.lines += e.lines;
    for (const h of e.hints) {
      const dup = entry.hints.some(
        (x) => x.file === e.file && x.rule === h.rule && x.line === h.line,
      );
      if (!dup) entry.hints.push({ ...h, file: e.file });
    }
    byLens.set(e.lens, entry);
  }
  return [...byLens.values()]
    .map((c) => ({
      ...c,
      files: [...c.files].sort(),
      hints: [...c.hints].sort(
        (a, b) => a.file.localeCompare(b.file) || (a.line ?? 0) - (b.line ?? 0),
      ),
    }))
    .sort((a, b) => a.lens.id.localeCompare(b.lens.id));
}

export function buildReviewMessage(changes: LensChanges[], cfg: Config): string {
  const plugins = changes.map((c) => c.lens.plugin).join(", ");
  const allFiles = new Set(changes.flatMap((c) => c.files));
  const out = [
    `${REVIEW_MARKER} Automatic review of the changes from this turn (${plugins}). Review only what changed in this turn, not the whole repository.`,
  ];
  for (const c of changes) {
    const shown = c.files.slice(0, cfg.review.maxFiles).map((f) => `\`${f}\``);
    const more = c.files.length - shown.length;
    out.push(
      "",
      `### ${c.lens.title}: follow the \`${c.lens.skill}\` skill`,
      `Files (${c.files.length}): ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}`,
      `Focus: ${c.lens.focus}.`,
    );
    if (c.hints.length) {
      out.push("Static hints (heuristic; confirm or dismiss each):");
      for (const h of c.hints) {
        out.push(`- \`${h.file}${h.line ? `:${h.line}` : ""}\` ${h.rule}: ${h.message}`);
      }
    }
  }
  const agents = changes.map((c) => `\`${c.lens.agent}\``).join(" and ");
  out.push(
    "",
    "How to respond:",
    "1. Read each skill above, then inspect the changed code (prefer `git diff` and the files listed).",
    allFiles.size >= DELEGATE_AT_FILES
      ? `2. This is a large change: delegate each lens to its read-only subagent (${agents}) in parallel, then consolidate.`
      : "2. Review the changes yourself; no subagent is needed for a change this size.",
    "3. Fix clear, low-risk problems in place. List anything that changes behavior, needs a product decision or is outside this turn's changes instead of changing it.",
    "4. End with a short **Review** section: findings by severity with `file:line`, what you fixed, and what remains. If nothing is wrong, say so in one line.",
  );
  return out.join("\n");
}

export function requestReview(payload: CanonicalHookInput, cfg: Config): CanonicalHookResult {
  if (
    !payload.conversationId ||
    (payload.status !== undefined && payload.status !== "completed") ||
    payload.error ||
    payload.continuationActive
  ) {
    return {};
  }
  const events = readEvents(payload.conversationId);
  const loop = payload.loopCount ?? 0;

  const lastDone = events.findLastIndex((e) => e.t === "done");
  const userStart = events.findLastIndex((e) => e.t === "prompt" && !e.review);
  if (lastDone > userStart && !events.slice(lastDone + 1).some(isEdit)) {
    return {};
  }
  const turnStart = Math.max(userStart, lastDone);
  const turnEvents = events.slice(turnStart + 1);
  const promptSeq = turnEvents.filter((e) => e.t === "prompt").length;

  // Every installed review plugin answers this stop with the same message, so parallel or
  // sequential stop hooks for the same turn/round return an identical follow-up.
  const lastRequestIdx = turnEvents.findLastIndex(isRequest);
  const lastEvent = lastRequestIdx >= 0 ? turnEvents[lastRequestIdx] : undefined;
  const answered =
    lastEvent &&
    isRequest(lastEvent) &&
    !turnEvents.slice(lastRequestIdx + 1).some((e) => e.t === "prompt" || e.t === "edit")
      ? lastEvent
      : undefined;
  if (answered && answered.promptSeq === promptSeq && answered.loop === loop) {
    return { followupMessage: answered.message };
  }

  const rounds = new Set(turnEvents.filter(isRequest).map((e) => `${e.promptSeq}:${e.loop}`)).size;
  if (rounds >= cfg.review.maxRounds) {
    markTurnDone(payload.conversationId, events);
    return {};
  }

  const lastRequest = events.findLastIndex(isRequest);
  const changes = collect(events.slice(Math.max(turnStart, lastRequest) + 1).filter(isEdit), cfg);
  if (!changes.length) {
    markTurnDone(payload.conversationId, events);
    return {};
  }
  const lines = Math.max(...changes.map((c) => c.lines));
  const hinted = changes.some((c) => c.hints.length > 0);
  if (lines < cfg.review.minChangedLines && !hinted) {
    markTurnDone(payload.conversationId, events);
    return {};
  }

  const message = buildReviewMessage(changes, cfg);
  append(payload.conversationId, { t: "request", at: Date.now(), promptSeq, loop, message });
  return { followupMessage: message };
}

/** Hook handlers shared by the review plugins; each plugin records only its own lens. */
export function reviewHooks(lens: ReviewLensId): Partial<Record<CanonicalHookEvent, HookHandler>> {
  return {
    beforePrompt(payload) {
      recordPrompt(payload, lens, loadConfig());
      return { continue: true };
    },
    afterFileEdit(payload) {
      recordEdit(payload, lens, loadConfig());
      return {};
    },
    stop(payload) {
      return requestReview(payload, loadConfig());
    },
  };
}
