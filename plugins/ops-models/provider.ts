import { loadAccount } from "./account.ts";
import { bool, list, obj, oneOf, str, ToolError, tool } from "./lib/core/schema-helpers.ts";
import type { ClientInfo, Provider } from "./lib/core/types.ts";
import { route, TASKS } from "./route.ts";

export const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,80}$/;

const NON_CURSOR_HARNESS_RE = /codex|antigravity|claude|gemini|opencode|copilot/i;

/** Return the non-Cursor harness name when MCP clientInfo identifies another harness, else null. */
export function nonCursorCaller(clientInfo?: ClientInfo): string | null {
  const name = clientInfo?.name?.trim();
  if (!name || /cursor/i.test(name)) return null;
  return NON_CURSOR_HARNESS_RE.test(name) ? name : null;
}

/** Strictly validate a model or subagent slug identifier with an actionable format error. */
export function assertValidModelIdentifier(
  value: string,
  field: string,
  kind: "subagent" | "model",
): void {
  if (MODEL_ID_RE.test(value)) return;
  const shown = value.length > 60 ? `${value.slice(0, 60)}…` : value;
  if (kind === "subagent") {
    throw new ToolError(
      `Invalid ${field} "${shown}": expected kebab-case subagent or model slug like 'evp-rd', 'code-reviewer', or 'grok-4.7-high-fast' (letters, digits, hyphens, underscores, '.', ':', '+'; starting with a letter or digit, max 81 chars), not display names.`,
    );
  }
  throw new ToolError(
    `Invalid ${field} "${shown}": expected model slug like 'grok-4.7' or 'claude-opus-5-5' (letters, digits, hyphens, underscores, '.', ':', '+'; starting with a letter or digit, max 81 chars), not display names.`,
  );
}

const tools = [
  tool({
    name: "models_account",
    title: "Account plan and models",
    tier: "read",
    description:
      'The signed-in Cursor plan, how much of the included model pool is left, and which models the Cursor CLI lists. Outside Cursor (Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, Copilot) or when the Cursor CLI is absent, returns `cli: null` and `plan: "unknown"` gracefully with `ready: true` so routing falls back to medium-effort defaults without error.',
    run: async () => {
      const account = await loadAccount(true);
      return {
        ...account,
        ready: true,
        ...(account.cli
          ? {}
          : {
              note: "Cursor CLI (`agent`) is not installed. Outside Cursor, manage models in your active harness; `models_route` falls back to medium-effort included defaults without failing.",
              install:
                "If using Cursor, install the Cursor CLI from https://cursor.com/docs/cli/installation and run `agent login` in a terminal. Do not pipe the install script.",
            }),
      };
    },
  }),
  tool({
    name: "models_route",
    title: "Choose model and effort",
    tier: "read",
    description:
      "Choose the model, effort and subagent id for one task from the account's plan and remaining included usage. routine and parallel work use Composer 2.5. Implementation uses Grok 4.7 at medium effort. Hard work, and frontier work that stays on Grok, raise effort only on Premium and above while more than 40% of the included pool remains. Fast mode is always off; a high-effort subagent id may still be the high-fast slug when that is the only high id allowed. A named third-party model bills from credit only when the CLI lists a third-party model. A missing model list stays on an included model. `taskModel` is null when the subagent should inherit the chat model. Pass the session's subagent allowlist as slug ids in `subagents` (not display names). Reuses the account read for 30 seconds.",
    input: obj(
      {
        task: oneOf(
          TASKS,
          "Task complexity tier: routine, implementation, parallel, hard, or frontier (not a freeform task description).",
        ),
        subagents: list(
          str(
            "Subagent or model slug id (e.g. 'grok-4.7-high-fast', 'evp-rd', 'code-reviewer'; letters, digits, hyphens/underscores, '.', ':', '+'; no spaces).",
          ),
          "Subagent model/allowlist slug ids from this session (not display names).",
          { maxItems: 30 },
        ),
        prefer: str("Model slug the user named (e.g. 'grok-4.7', 'claude-opus-5-5'; no spaces)."),
        longContext: bool("The task needs more than the 256k window.", false),
      },
      ["task"],
    ),
    run: async (a, ctx) => {
      const subagents = a.subagents ?? [];
      for (let i = 0; i < subagents.length; i += 1) {
        assertValidModelIdentifier(subagents[i] ?? "", `subagents[${i}]`, "subagent");
      }
      if (a.prefer !== undefined) {
        assertValidModelIdentifier(a.prefer, "prefer", "model");
      }
      const callerHarness = nonCursorCaller(ctx.clientInfo);
      return route({
        ...a,
        account: callerHarness
          ? { plan: "unknown", includedRemaining: null, thirdParty: null, models: [], cli: null }
          : await loadAccount(),
        subagents,
        callerHarness,
      });
    },
  }),
];

const provider: Provider = {
  id: "models",
  displayName: "Models",
  version: "1.0.0",
  bin: "node",
  onboarding: { status: "models_account", skill: "model-routing" },
  instructions: {
    read: "Reads the Cursor plan and included-usage headroom from the Cursor CLI when available, and chooses a model and effort per task. Outside Cursor (Antigravity, Claude Code, Codex, Gemini CLI, OpenCode, Copilot), degrades gracefully to unknown plan / medium-effort defaults without error.",
    write: "No write tools.",
  },
  tools,
};

export default provider;
