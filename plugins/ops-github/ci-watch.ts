import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { opsHome } from "./lib/core/config.ts";
import { type HookHandler, hashPrompt, isMidTurnPrompt } from "./lib/core/hook-runtime.ts";
import type {
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
} from "./lib/core/types.ts";

/** Prefix of automatic CI-watch follow-ups; prompts starting with it are not user turns. */
export const GITHUB_WATCH_MARKER = "[ops-github]";

const SYSTEM_PREFIXES = [
  "[ops-review]",
  "[ops-memory]",
  "[ops-control]",
  GITHUB_WATCH_MARKER,
] as const;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const WATCH_CMD_RE = /\bops(?:\.cmd|\.exe)?\s+(?:github\s+pr-wait|wait\s+(?:pr|pr-wait|run))\b/i;

interface PromptEvent {
  t: "prompt";
  at: number;
  system: boolean;
  promptHash?: string;
}
interface PendingWatchEvent {
  t: "pending";
  at: number;
  tool: string;
  watchCommand: string;
}
interface WatchedEvent {
  t: "watched";
  at: number;
}
interface RequestedEvent {
  t: "requested";
  at: number;
}
interface DoneEvent {
  t: "done";
  at: number;
}
type WatchEvent = PromptEvent | PendingWatchEvent | WatchedEvent | RequestedEvent | DoneEvent;

function watchStateDir(): string {
  return join(opsHome(), "state", "github-ci-watch");
}

function logPath(conversation: string): string {
  return join(watchStateDir(), `${conversation.replace(/[^\w.-]/g, "_")}.jsonl`);
}

function append(conversation: string, event: WatchEvent): void {
  mkdirSync(watchStateDir(), { recursive: true });
  appendFileSync(logPath(conversation), `${JSON.stringify(event)}\n`);
}

function readEvents(conversation: string): WatchEvent[] {
  const path = logPath(conversation);
  if (!existsSync(path)) return [];
  const events: WatchEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as WatchEvent);
    } catch {
      // Torn concurrent append; skip line.
    }
  }
  return events;
}

function pruneOldLogs(now: number): void {
  const dir = watchStateDir();
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      if (now - statSync(path).mtimeMs > RETENTION_MS) rmSync(path, { force: true });
    } catch {
      // Removed concurrently.
    }
  }
}

function isSystemFollowup(prompt: string | undefined): boolean {
  const text = (prompt ?? "").trimStart();
  return SYSTEM_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function currentTurnEvents(events: readonly WatchEvent[]): readonly WatchEvent[] {
  let start = 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e?.t === "prompt" && !e.system) {
      start = i;
      break;
    }
  }
  return events.slice(start);
}

/** Derive an `ops github pr-wait` or `ops wait run` command from an `afterMcp` payload. */
export function extractWatchCommand(payload: CanonicalHookInput): string | null {
  const tool = payload.mcpTool ?? payload.toolName ?? "";
  const baseTool = tool.replace(/^mcp_[^_]+_/, "");
  const input =
    payload.toolInput && typeof payload.toolInput === "object"
      ? (payload.toolInput as Record<string, unknown>)
      : {};
  const repo = typeof input.repo === "string" ? input.repo : undefined;

  if (payload.resultJson) {
    try {
      const parsed = JSON.parse(payload.resultJson) as Record<string, unknown>;
      if (typeof parsed.watchCommand === "string" && parsed.watchCommand.trim()) {
        return parsed.watchCommand.trim();
      }
      if (
        parsed.promotePr &&
        typeof parsed.promotePr === "object" &&
        typeof (parsed.promotePr as { number?: unknown }).number === "number" &&
        repo
      ) {
        return `ops github pr-wait ${repo}#${(parsed.promotePr as { number: number }).number}`;
      }
    } catch {
      const urlMatch =
        /https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/([0-9]+)/.exec(
          payload.resultJson,
        );
      if (urlMatch?.[1] && urlMatch[2]) {
        return `ops github pr-wait ${urlMatch[1]}#${urlMatch[2]}`;
      }
    }
  }

  if (baseTool.endsWith("github_run_rerun") && repo && typeof input.runId === "string") {
    return `ops wait run ${repo} ${input.runId} --settle 5`;
  }
  if (baseTool.endsWith("github_pr_create") && repo) {
    return `ops github pr-wait ${repo}#<number>`;
  }
  return null;
}

/** Build the `beforePrompt`, `afterMcp`, `afterShell`, and `stop` handlers for ops-github CI watching. */
export function githubCiWatchHooks(
  now = () => Date.now(),
): Partial<Record<CanonicalHookEvent, HookHandler>> {
  return {
    beforePrompt: (payload) => {
      const conv = payload.conversationId;
      if (!conv) return {};
      const t = now();
      pruneOldLogs(t);
      const events = readEvents(conv);
      const system = isSystemFollowup(payload.prompt);
      if (isMidTurnPrompt(events, payload, system)) return {};
      append(conv, { t: "prompt", at: t, system, promptHash: hashPrompt(payload.prompt) });
      return {};
    },

    afterMcp: (payload) => {
      const conv = payload.conversationId;
      if (!conv || payload.error?.trim()) return {};
      const tool = payload.mcpTool ?? payload.toolName ?? "";
      if (tool.endsWith("github_pr_auto_merge")) {
        append(conv, { t: "watched", at: now() });
        return {};
      }
      if (
        tool.endsWith("github_pr_create") ||
        tool.endsWith("github_pr_merge") ||
        tool.endsWith("github_run_rerun")
      ) {
        const watchCommand = extractWatchCommand(payload);
        if (watchCommand) {
          append(conv, { t: "pending", at: now(), tool, watchCommand });
        }
      }
      return {};
    },

    beforeShell: (payload) => {
      const conv = payload.conversationId;
      if (!conv) return {};
      if (WATCH_CMD_RE.test(payload.command ?? "")) {
        append(conv, { t: "watched", at: now() });
      }
      return {};
    },

    afterShell: (payload) => {
      const conv = payload.conversationId;
      if (!conv) return {};
      if (WATCH_CMD_RE.test(payload.command ?? "")) {
        append(conv, { t: "watched", at: now() });
      }
      return {};
    },

    stop: (payload): CanonicalHookResult => {
      const conv = payload.conversationId;
      if (!conv) return {};
      const events = readEvents(conv);
      const turn = currentTurnEvents(events);
      const alreadyRequested = turn.some((e) => e.t === "requested");
      if (alreadyRequested) {
        append(conv, { t: "done", at: now() });
        return {};
      }

      const lastPendingIdx = turn.findLastIndex((e) => e.t === "pending");
      if (lastPendingIdx === -1) {
        append(conv, { t: "done", at: now() });
        return {};
      }
      const watchedAfterPending = turn.slice(lastPendingIdx + 1).some((e) => e.t === "watched");
      if (watchedAfterPending) {
        append(conv, { t: "done", at: now() });
        return {};
      }

      const pending = turn[lastPendingIdx] as PendingWatchEvent;
      append(conv, { t: "requested", at: now() });
      const reason = [
        `${GITHUB_WATCH_MARKER} You called \`${pending.tool}\` in this turn without attaching an event-driven CI watcher.`,
        "",
        `Launch \`${pending.watchCommand}\` as a single background shell task (\`WaitMsBeforeAsync: 500\`, \`NotificationTimeoutSeconds: 900\`) so you wake automatically on pass or fail-fast failure.`,
        "If CI is intentionally not applicable (e.g. draft PR with no workflows or waiting on user promotion), reply with one short line explaining why and stop.",
      ].join("\n");
      return { followupMessage: reason };
    },
  };
}
