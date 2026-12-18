// GENERATED from packages/core/memory-harvest.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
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
import { loadConfig, memoryHarvestDir } from "./config.ts";
import { type HookHandler, hashPrompt, isMidTurnPrompt } from "./hook-runtime.ts";
import type {
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
  Config,
} from "./types.ts";

/** Prefix of every automatic memory-harvest request; prompts starting with it are not user turns. */
export const MEMORY_MARKER = "[ops-memory]";

/** Prefix of automatic review follow-ups; prompts starting with it are not user turns. */
const REVIEW_MARKER = "[ops-review]";

/** Prefix of automatic control gap-report follow-ups; prompts starting with it are not user turns. */
const CONTROL_MARKER = "[ops-control]";

/** Prefix of automatic GitHub CI-watch follow-ups; prompts starting with it are not user turns. */
const GITHUB_MARKER = "[ops-github]";

const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

interface PromptEvent {
  t: "prompt";
  at: number;
  /** True when the prompt is an ops-review or ops-memory follow-up, not a user turn. */
  system: boolean;
  promptHash?: string;
}
interface RequestEvent {
  t: "request";
  at: number;
  promptSeq: number;
  loop: number;
  message: string;
}
interface DoneEvent {
  t: "done";
  at: number;
}
type HarvestEvent = PromptEvent | RequestEvent | DoneEvent;

const isRequest = (e: HarvestEvent): e is RequestEvent => e.t === "request";

function logPath(conversation: string): string {
  return join(memoryHarvestDir(), `${conversation.replace(/[^\w.-]/g, "_")}.jsonl`);
}

function append(conversation: string, event: HarvestEvent): void {
  mkdirSync(memoryHarvestDir(), { recursive: true });
  appendFileSync(logPath(conversation), `${JSON.stringify(event)}\n`);
}

function readEvents(conversation: string): HarvestEvent[] {
  const path = logPath(conversation);
  if (!existsSync(path)) return [];
  const events: HarvestEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as HarvestEvent);
    } catch {
      // Torn concurrent append; keep the rest.
    }
  }
  return events;
}

function pruneOldLogs(now: number): void {
  const dir = memoryHarvestDir();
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

export function harvestEnabled(cfg: Config = loadConfig()): boolean {
  const env = process.env.OPS_MEMORY_HARVEST?.toLowerCase();
  if (env === "0" || env === "off" || env === "false") return false;
  return cfg.memory.harvest.enabled !== false;
}

function isSystemPrompt(prompt: string | undefined): boolean {
  const text = (prompt ?? "").trimStart();
  return (
    text.startsWith(REVIEW_MARKER) ||
    text.startsWith(MEMORY_MARKER) ||
    text.startsWith(CONTROL_MARKER) ||
    text.startsWith(GITHUB_MARKER)
  );
}

export function buildHarvestMessage(): string {
  return [
    `${MEMORY_MARKER} Harvest lasting knowledge from this turn only (not the whole chat).`,
    "",
    "Follow the `memory` skill. If this turn revealed facts a later conversation would otherwise rediscover — user profile knowledge (scope `user`: `fact`, working/communication `preference`, behavioral `trait`, or `mental_model`), project decisions/conventions (`project:<owner>/<repo>`), or global components/oss-projects — call `memory_remember` once with atomic present-tense observations (and `memory_forget` for replaced facts). Credentials are rejected; do not dump the transcript.",
    "If nothing lasting belongs in the graph, reply with one short line that says so and stop.",
  ].join("\n");
}

function markTurnDone(conversation: string, events: readonly HarvestEvent[]): void {
  if (events.length === 0 || events.at(-1)?.t === "done") return;
  append(conversation, { t: "done", at: Date.now() });
}

export function recordHarvestPrompt(payload: CanonicalHookInput, cfg: Config = loadConfig()): void {
  if (!payload.conversationId || !harvestEnabled(cfg)) return;
  pruneOldLogs(Date.now());
  const system = isSystemPrompt(payload.prompt);
  const events = readEvents(payload.conversationId);
  if (isMidTurnPrompt(events, payload, system)) return;
  append(payload.conversationId, {
    t: "prompt",
    at: Date.now(),
    system,
    promptHash: hashPrompt(payload.prompt),
  });
}

export function requestHarvest(
  payload: CanonicalHookInput,
  cfg: Config = loadConfig(),
): CanonicalHookResult {
  if (
    !payload.conversationId ||
    !harvestEnabled(cfg) ||
    (payload.status !== undefined && payload.status !== "completed") ||
    payload.error ||
    payload.continuationActive
  ) {
    return {};
  }
  const events = readEvents(payload.conversationId);
  const loop = payload.loopCount ?? 0;

  const userStart = events.findLastIndex((e) => e.t === "prompt" && !e.system);
  if (userStart < 0) return {};

  const lastDone = events.findLastIndex((e) => e.t === "done");
  if (lastDone > userStart) return {};

  const turnEvents = events.slice(userStart + 1);
  const lastPrompt = events.findLast((e) => e.t === "prompt");
  if (lastPrompt?.system) {
    markTurnDone(payload.conversationId, events);
    return {};
  }

  const promptSeq = turnEvents.filter((e) => e.t === "prompt").length;
  const lastRequestIdx = turnEvents.findLastIndex(isRequest);
  const lastEvent = lastRequestIdx >= 0 ? turnEvents[lastRequestIdx] : undefined;
  const answered =
    lastEvent &&
    isRequest(lastEvent) &&
    !turnEvents.slice(lastRequestIdx + 1).some((e) => e.t === "prompt")
      ? lastEvent
      : undefined;
  if (answered && answered.promptSeq === promptSeq && answered.loop === loop) {
    return { followupMessage: answered.message };
  }

  const rounds = new Set(turnEvents.filter(isRequest).map((e) => `${e.promptSeq}:${e.loop}`)).size;
  if (rounds >= cfg.memory.harvest.maxRounds) {
    markTurnDone(payload.conversationId, events);
    return {};
  }

  const message = buildHarvestMessage();
  append(payload.conversationId, { t: "request", at: Date.now(), promptSeq, loop, message });
  return { followupMessage: message };
}

/** Hook handlers for ops-memory harvest (prompt recording + stop follow-up). */
export function memoryHarvestHooks(): Partial<Record<CanonicalHookEvent, HookHandler>> {
  return {
    beforePrompt(payload) {
      recordHarvestPrompt(payload, loadConfig());
      return { continue: true };
    },
    stop(payload) {
      return requestHarvest(payload, loadConfig());
    },
  };
}
