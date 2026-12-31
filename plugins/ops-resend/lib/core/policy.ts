// GENERATED from packages/core/policy.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import { privilegedEnabled } from "./config.ts";
import { redactDeep, truncate } from "./redact.ts";
import type {
  CanonicalHookInput,
  CanonicalHookResult,
  Config,
  Decision,
  Provider,
  ShellRule,
  Tool,
  ToolClass,
} from "./types.ts";

const RANK: Record<Decision, number> = { allow: 0, ask: 1, deny: 2 };

export function strictest(...decisions: (Decision | undefined)[]): Decision {
  return decisions
    .filter((d): d is Decision => d !== undefined)
    .reduce<Decision>((a, b) => (RANK[b] > RANK[a] ? b : a), "allow");
}

const PRIVILEGED_VERBS = new Set([
  "delete",
  "destroy",
  "remove",
  "rm",
  "terminate",
  "purge",
  "drop",
  "revoke",
  "merge",
  "transfer",
  "rollback",
  "promote",
  "buy",
  "purchase",
  "wipe",
  "truncate",
  "force",
  "kill",
  "reset",
]);
const WRITE_VERBS = new Set([
  "create",
  "update",
  "edit",
  "patch",
  "put",
  "post",
  "set",
  "add",
  "write",
  "upload",
  "push",
  "deploy",
  "redeploy",
  "publish",
  "release",
  "rerun",
  "rerequest",
  "retry",
  "cancel",
  "start",
  "stop",
  "restart",
  "pause",
  "unpause",
  "resume",
  "invoke",
  "run",
  "execute",
  "exec",
  "assign",
  "approve",
  "dismiss",
  "reply",
  "comment",
  "label",
  "fork",
  "enable",
  "disable",
  "send",
  "submit",
  "sync",
  "invalidate",
  "restore",
  "replace",
  "rename",
  "move",
  "copy",
  "import",
  "accept",
  "activate",
  "complete",
  "upsert",
  "extend",
  "stage",
  "record",
  "request",
  "verify",
  "issue",
]);
const READ_VERBS = new Set([
  "get",
  "list",
  "search",
  "describe",
  "read",
  "view",
  "fetch",
  "count",
  "aggregate",
  "inspect",
  "query",
  "lookup",
  "show",
  "find",
  "browse",
  "checks",
  "status",
]);
// Nouns that collide with verbs in common MCP tool names (e.g. GitHub "issue_read", "pull_request_read").
const NOUN_WHEN_FOLLOWED_BY_READ = new Set(["issue", "request"]);

function tokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Heuristic risk tier for a third-party MCP tool name. */
export function classifyToolName(name: string | undefined): ToolClass {
  const toks = tokens(name ?? "");
  const hasRead = toks.some((t) => READ_VERBS.has(t));
  if (toks.some((t) => PRIVILEGED_VERBS.has(t))) return "privileged";
  const writeHits = toks.filter(
    (t) => WRITE_VERBS.has(t) && !(hasRead && NOUN_WHEN_FOLLOWED_BY_READ.has(t)),
  );
  if (writeHits.length) return "write";
  if (hasRead) return "read";
  return "unknown";
}

export interface ShellEvaluation {
  permission: Decision;
  matches: ShellRule[];
}

/** Match a shell command against rules; rules with `when` apply only when it returns true. */
export function evaluateShell(
  command: string | undefined,
  rules: readonly ShellRule[],
  payload: CanonicalHookInput = { harness: "canonical", event: "beforeShell" },
): ShellEvaluation {
  const normalized = (command ?? "").replace(/\s+/g, " ");
  const matches = rules.filter((r) => r.re.test(normalized) && (!r.when || r.when(payload)));
  const permission = strictest(...matches.map((m) => m.decision));
  return { permission, matches };
}

export function shellResponse(
  { permission, matches }: ShellEvaluation,
  label: string,
): CanonicalHookResult {
  if (permission === "allow") return { decision: "allow" };
  const matched = matches.filter((m) => m.decision === permission);
  const reasons = matched.map((m) => `- ${m.reason} [${m.id}]`).join("\n");
  const ruleIds = matched.map((m) => m.id).join(", ");
  const verb = permission === "deny" ? "blocked" : "requires approval";
  return {
    decision: permission,
    reason: `${label} guardrail [${ruleIds}]: ${reasons}`,
    userMessage: `${label} guardrail: this command ${verb}.\n${reasons}`,
    agentMessage:
      permission === "deny"
        ? `Blocked by ${label} policy [${ruleIds}]:\n${reasons}\nDo not retry or work around this. Explain the block to the user and propose a safer alternative.`
        : `${label} policy [${ruleIds}] requires explicit user approval:\n${reasons}`,
  };
}

function parseToolInput(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object") return raw as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(typeof raw === "string" ? raw : "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function summarizeArgs(tool: Tool, args: Record<string, unknown>): string {
  const { confirm: _confirm, ...rest } = args;
  const fallback = truncate(JSON.stringify(redactDeep(rest)), 300);
  if (!tool.summarize) return fallback;
  try {
    return truncate(String(tool.summarize(args)), 500);
  } catch {
    return fallback;
  }
}

export function ownServerPattern(providerId: string): RegExp {
  return new RegExp(`(^|[^a-z0-9])ops-${providerId}[-_](read|write)$`, "i");
}

/** Decision for calls to this provider's own read/write MCP servers; null for any other server. */
export function decideOwnMcp(
  provider: Provider,
  payload: CanonicalHookInput,
  cfg: Config,
): CanonicalHookResult | null {
  const server = payload.mcpServer ?? "";
  const toolName = payload.mcpTool ?? payload.toolName;
  const match = server.match(ownServerPattern(provider.id));
  if (!match) return null;
  const serverTier = match[2]?.toLowerCase();
  const tool = provider.tools.find((t) => t.name === toolName);
  const label = provider.displayName;

  if (!tool) {
    return {
      decision: "deny",
      reason: `${label}: unknown tool "${toolName}" on ${server} [own-mcp-unknown-tool].`,
      userMessage: `${label}: unknown tool "${toolName}" on ${server} [own-mcp-unknown-tool].`,
      agentMessage: "Unknown tool for this server; blocked by policy [own-mcp-unknown-tool].",
    };
  }
  if (serverTier === "read" && tool.tier !== "read") {
    return {
      decision: "deny",
      reason: `${label}: ${tool.name} is not a read tool [own-mcp-read-only].`,
      userMessage: `${label}: ${tool.name} is not a read tool [own-mcp-read-only].`,
      agentMessage: "The read server may only run read tools [own-mcp-read-only].",
    };
  }
  const summary = summarizeArgs(tool, parseToolInput(payload.toolInput));

  switch (tool.tier) {
    case "read":
      return { decision: "allow" };
    case "write":
      return {
        decision: "ask",
        userMessage: `${label} WRITE: ${tool.title}\n${summary}`,
        agentMessage: `${tool.name} changes ${label} state and needs user approval.`,
      };
    case "privileged":
      if (!privilegedEnabled(provider.id, cfg)) {
        return {
          decision: "deny",
          reason: `${label}: privileged action ${tool.name} is disabled [own-mcp-privileged-disabled].`,
          userMessage: `${label}: privileged action ${tool.name} is disabled [own-mcp-privileged-disabled].`,
          agentMessage: `Privileged ${label} actions are disabled [own-mcp-privileged-disabled]. Ask the user to confirm enabling them in-flow via control_privileged_set(provider: "${provider.id}", allowPrivileged: true, confirm: "privileged:${provider.id}:enable"), or set providers.${provider.id}.allowPrivileged=true in ~/.ops/config.json.`,
        };
      }
      return {
        decision: "ask",
        userMessage: `${label} PRIVILEGED (high impact): ${tool.title}\n${summary}\nConfirm only if you have verified the exact target.`,
        agentMessage: `${tool.name} is a high-impact ${label} action and needs explicit user approval.`,
      };
    default: {
      const unreachable: never = tool.tier;
      throw new Error(`Unhandled tier: ${String(unreachable)}`);
    }
  }
}

const OWN_SERVER_ANY = /(^|[^a-z0-9])ops-[a-z0-9]+[-_](read|write)$/i;

/** Decision for MCP servers not managed by the ops plugins (official vendor servers, user servers, ...). */
export function decideThirdPartyMcp(
  payload: CanonicalHookInput,
  cfg: Config,
): CanonicalHookResult & { decision: Decision } {
  const server = payload.mcpServer;
  const toolName = payload.mcpTool ?? payload.toolName;
  const policy = cfg.thirdPartyMcp;
  if (server && OWN_SERVER_ANY.test(server)) return { decision: "allow" };
  if (!server) {
    return {
      decision: "deny",
      reason: "MCP call without a server name was blocked [third-party-mcp-unidentified].",
      userMessage: "MCP call without a server name was blocked [third-party-mcp-unidentified].",
      agentMessage: "Unidentified MCP server; blocked by policy [third-party-mcp-unidentified].",
    };
  }
  const normalized = tokens(toolName ?? "").join("_");
  const denied = policy.deniedTools.find((p) => new RegExp(p, "i").test(normalized));
  if (denied) {
    return {
      decision: "deny",
      reason: `${server} › ${toolName} is blocked [third-party-mcp-denied-tool:${denied}].`,
      userMessage: `${server} › ${toolName} is a destructive tool and is blocked [third-party-mcp-denied-tool:${denied}].`,
      agentMessage: `Destroying databases, projects, clusters, buckets or repositories through MCP is not allowed [third-party-mcp-denied-tool:${denied}]. Do not retry with another tool or the CLI; explain the block to the user.`,
    };
  }
  if (policy.trustedServers.some((p) => new RegExp(p, "i").test(server))) {
    return { decision: "allow" };
  }

  let effective: Record<ToolClass, Decision> = {
    read: policy.read,
    write: policy.write,
    privileged: policy.privileged,
    unknown: policy.unknown,
  };
  for (const [pattern, override] of Object.entries(policy.serverOverrides)) {
    if (new RegExp(pattern, "i").test(server)) effective = { ...effective, ...override };
  }
  const tier = classifyToolName(toolName);
  const decision = effective[tier];
  if (decision === "allow") return { decision };

  const args = truncate(JSON.stringify(redactDeep(parseToolInput(payload.toolInput))), 300);
  return {
    decision,
    reason: `${server} › ${toolName} classified as ${tier.toUpperCase()} [third-party-mcp-policy:${tier}].`,
    userMessage: `${server} › ${toolName} classified as ${tier.toUpperCase()} [third-party-mcp-policy:${tier}].\n${args}`,
    agentMessage:
      decision === "deny"
        ? `Third-party MCP policy blocks ${tier} tools on ${server} [third-party-mcp-policy:${tier}]. Use the ops-* servers or ask the user.`
        : `Third-party MCP ${tier} tool requires user approval [third-party-mcp-policy:${tier}].`,
  };
}
