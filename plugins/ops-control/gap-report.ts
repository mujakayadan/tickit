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

/** Prefix of automatic control gap-report follow-ups; prompts starting with it are not user turns. */
export const CONTROL_MARKER = "[ops-control]";

const SYSTEM_PREFIXES = ["[ops-review]", "[ops-memory]", "[ops-github]", CONTROL_MARKER] as const;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Matches explicit statements in an assistant response indicating a missing `ops-*` tool/flag
 * or a manual UI/CLI fallback caused by a suite gap.
 */
const RESPONSE_GAP_RE =
  /\b(?:ops-[a-z0-9_-]+\s+(?:has no|lacks|doesn't have|does not have|missing)\b|no\s+(?:ops-[a-z0-9_-]+\s+|mcp\s+)?[a-z0-9_]+\s+tool\b|has no\s+[a-z0-9_]+(?:_[a-z0-9]+)+\s+tool\b|lacks\s+(?:a|an)\s+[a-z0-9_]+\s+tool\b|no\s+mcp\s+(?:tool|destroy|create|delete|write)\b)/i;

const GUARDRAIL_BLOCK_RE = /\bUse ops-[a-z0-9_-]+ MCP tools instead of raw\b/i;

interface PromptEvent {
  t: "prompt";
  at: number;
  system: boolean;
  promptHash?: string;
}
interface SignalEvent {
  t: "signal";
  at: number;
  kind: "mcp-error" | "guardrail-block";
  detail: string;
}
interface ReportedEvent {
  t: "reported";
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
type GapEvent = PromptEvent | SignalEvent | ReportedEvent | RequestedEvent | DoneEvent;

function gapStateDir(): string {
  return join(opsHome(), "state", "control-gaps");
}

function logPath(conversation: string): string {
  return join(gapStateDir(), `${conversation.replace(/[^\w.-]/g, "_")}.jsonl`);
}

function append(conversation: string, event: GapEvent): void {
  mkdirSync(gapStateDir(), { recursive: true });
  appendFileSync(logPath(conversation), `${JSON.stringify(event)}\n`);
}

function readEvents(conversation: string): GapEvent[] {
  const path = logPath(conversation);
  if (!existsSync(path)) return [];
  const events: GapEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as GapEvent);
    } catch {
      // Torn concurrent append; skip line.
    }
  }
  return events;
}

function pruneOldLogs(now: number): void {
  const dir = gapStateDir();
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

function extractResponseText(payload: CanonicalHookInput): string {
  const candidates: unknown[] = [
    payload.output,
    payload.raw?.response,
    payload.raw?.last_assistant_message,
    payload.raw?.assistantMessage,
    payload.raw?.message,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) return c;
  }
  return "";
}

/** Detect an explicit missing-tool or suite-gap statement in assistant response text. */
export function detectResponseGap(text: string): string | null {
  const match = RESPONSE_GAP_RE.exec(text);
  return match ? match[0] : null;
}

function currentTurnEvents(events: readonly GapEvent[]): readonly GapEvent[] {
  let start = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.t === "prompt" && !e.system) {
      start = i;
      break;
    }
  }
  return events.slice(start);
}

/** Build the `beforePrompt`, `afterMcp`, `afterShell`, and `stop` handlers for ops-control gap reporting. */
export function controlGapHooks(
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
      if (!conv) return {};
      const tool = payload.mcpTool ?? payload.toolName ?? "";
      if (tool === "control_report" || tool.endsWith("_control_report")) {
        append(conv, { t: "reported", at: now() });
        return {};
      }
      const server = payload.mcpServer ?? "";
      const err = (payload.error ?? "").trim();
      if (server.startsWith("ops-") && err) {
        append(conv, {
          t: "signal",
          at: now(),
          kind: "mcp-error",
          detail: `${server}/${tool || "tool"}: ${err.slice(0, 120)}`,
        });
      }
      return {};
    },

    afterShell: (payload) => {
      const conv = payload.conversationId;
      if (!conv) return {};
      const combined = `${payload.error ?? ""}\n${payload.output ?? ""}`;
      if (GUARDRAIL_BLOCK_RE.test(combined)) {
        append(conv, {
          t: "signal",
          at: now(),
          kind: "guardrail-block",
          detail: "shell command blocked by ops-* MCP guardrail",
        });
      }
      return {};
    },

    stop: (payload): CanonicalHookResult => {
      const conv = payload.conversationId;
      if (!conv) return {};
      const events = readEvents(conv);
      const turn = currentTurnEvents(events);
      const alreadyReported = turn.some((e) => e.t === "reported");
      const alreadyRequested = turn.some((e) => e.t === "requested");
      if (alreadyReported || alreadyRequested) {
        append(conv, { t: "done", at: now() });
        return {};
      }

      const signals = turn.filter((e): e is SignalEvent => e.t === "signal");
      const responseGap = detectResponseGap(extractResponseText(payload));
      if (signals.length === 0 && !responseGap) {
        append(conv, { t: "done", at: now() });
        return {};
      }

      append(conv, { t: "requested", at: now() });
      const summary = responseGap
        ? `Your response mentioned a suite gap ("${responseGap}").`
        : `This turn hit an ops-* tool error or guardrail block (${signals[0]?.detail ?? "suite gap"}).`;
      const reason = [
        `${CONTROL_MARKER} ${summary}`,
        "",
        "If an ops-* MCP server lacked a tool, parameter, or capability (or failed/truncated), call `control_report` (`ops-control_read`) once with sanitized details (`feature_request`, `new_plugin`, or `bug`) before finishing.",
        "If the error was user input or already resolved with no suite gap, reply with one short line and stop.",
      ].join("\n");
      return { followupMessage: reason };
    },
  };
}
