import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { audit } from "../lib/core/audit.ts";
import { loadConfig } from "../lib/core/config.ts";
import { type HookHandler, runHook } from "../lib/core/hook-runtime.ts";
import {
  decideThirdPartyMcp,
  evaluateShell,
  type ShellEvaluation,
  shellResponse,
  strictest,
} from "../lib/core/policy.ts";
import { findSecrets, truncate } from "../lib/core/redact.ts";
import type {
  CanonicalHookEvent,
  CanonicalHookInput,
  CanonicalHookResult,
  Config,
  Decision,
  HarnessId,
} from "../lib/core/types.ts";
import {
  EXEC_TOOL,
  inputStrings,
  isTextOnly,
  normalizeCommand,
  SHELL_RULES,
  withOverrides,
} from "./guardrails.ts";

const ALLOW: ShellEvaluation = { permission: "allow", matches: [] };
const SHELL_TOOL_NAMES = new Set([
  "bash",
  "exec_command",
  "run_shell_command",
  "run_command",
  "shell",
  "shell_command",
  "local_shell",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function resolveHarness(
  payload: CanonicalHookInput,
  env: NodeJS.ProcessEnv = process.env,
): HarnessId {
  if (payload.harness && payload.harness !== "canonical") return payload.harness;
  const top = payload as unknown as Record<string, unknown>;
  const raw = asRecord(payload.raw) ?? top;
  const rawTool = typeof top.tool_name === "string" ? top.tool_name : payload.toolName;
  if (
    "turn_id" in raw ||
    "permission_mode" in raw ||
    "transcript_path" in raw ||
    rawTool === "exec_command"
  ) {
    return "codex";
  }
  if (typeof top.hookEventName === "string" || "toolCall" in raw) return "antigravity";
  if ("mcp_server_name" in raw || "generation_id" in raw) return "cursor";
  if (typeof raw.hook_event_name === "string") {
    if (env.CODEX_HOME || env.CODEX_SANDBOX) return "codex";
    return "claude-code";
  }
  return payload.harness;
}

function resolveToolName(payload: CanonicalHookInput): string | undefined {
  if (payload.mcpTool) return payload.mcpTool;
  if (payload.toolName) return payload.toolName;
  const top = payload as unknown as Record<string, unknown>;
  if (typeof top.tool_name === "string") return top.tool_name;
  const raw = asRecord(payload.raw);
  if (typeof raw?.tool_name === "string") return raw.tool_name;
  const toolCall = asRecord(top.toolCall ?? raw?.toolCall);
  return typeof toolCall?.name === "string" ? toolCall.name : undefined;
}

function extractRawToolInput(payload: CanonicalHookInput): unknown {
  if (payload.toolInput !== undefined) return payload.toolInput;
  const top = payload as unknown as Record<string, unknown>;
  if (top.tool_input !== undefined) return top.tool_input;
  const raw = asRecord(payload.raw);
  if (raw?.tool_input !== undefined) return raw.tool_input;
  const toolCall = asRecord(top.toolCall ?? raw?.toolCall);
  return toolCall?.args;
}

function resolveShellCommand(payload: CanonicalHookInput): string | undefined {
  if (typeof payload.command === "string") return payload.command;
  const parsed = parseInput(extractRawToolInput(payload));
  const obj = asRecord(parsed);
  if (!obj) return undefined;
  if (typeof obj.command === "string") return obj.command;
  if (typeof obj.cmd === "string") return obj.cmd;
  if (typeof obj.CommandLine === "string") return obj.CommandLine;
  if (Array.isArray(obj.command) && obj.command.every((x) => typeof x === "string")) {
    return obj.command.join(" ");
  }
  return undefined;
}

function resolveMcpIdentity(payload: CanonicalHookInput): {
  mcpServer: string | undefined;
  mcpTool: string | undefined;
} {
  let mcpServer = payload.mcpServer;
  let mcpTool = payload.mcpTool ?? resolveToolName(payload);
  if (!mcpServer && mcpTool?.startsWith("mcp__")) {
    const parts = mcpTool.slice("mcp__".length).split("__");
    if (parts.length >= 2 && parts[0]) {
      mcpServer = parts[0];
      mcpTool = parts.slice(1).join("__");
    }
  }
  return { mcpServer, mcpTool };
}

function secretResponse(kinds: string[], where: string): CanonicalHookResult {
  return {
    decision: "deny",
    reason: `ops guardrail [core-secret-guard]: ${where} contains credential material (${kinds.join(", ")}).`,
    userMessage: `ops guardrail [core-secret-guard]: ${where} contains credential material (${kinds.join(", ")}).`,
    agentMessage: `Blocked [core-secret-guard]: ${where} contains credentials (${kinds.join(", ")}). Never inline secrets; use CLI profiles, environment variables or a secret manager.`,
  };
}

function evaluateCommand(
  command: string | undefined,
  cfg: Config,
  payload: CanonicalHookInput,
): ShellEvaluation {
  if (isTextOnly(command ?? "")) return ALLOW;
  return evaluateShell(
    normalizeCommand(command),
    withOverrides(SHELL_RULES, cfg.guardrails?.shell?.overrides),
    payload,
  );
}

function parseInput(raw: unknown): unknown {
  if (raw && typeof raw === "object") return raw;
  try {
    return JSON.parse(typeof raw === "string" ? raw : "{}");
  } catch {
    return { raw };
  }
}

export function createCoreGuardHandlers(): Partial<Record<CanonicalHookEvent, HookHandler>> {
  const beforeShell = (payload: CanonicalHookInput): CanonicalHookResult => {
    const harness = resolveHarness(payload);
    const command = resolveShellCommand(payload);
    const effectivePayload: CanonicalHookInput = {
      ...payload,
      harness,
      ...(command !== undefined ? { command } : {}),
    };
    const kinds = findSecrets(command);
    if (kinds.length) {
      audit({
        source: "hook",
        event: "beforeShell",
        harness,
        command: truncate(command ?? "", 500),
        decision: "deny",
        rules: ["core-secret-guard"],
        kinds,
      });
      return secretResponse(kinds, "this command");
    }
    const result = evaluateCommand(command, loadConfig(), effectivePayload);
    if (result.permission !== "allow") {
      audit({
        source: "hook",
        event: "beforeShell",
        harness,
        command: truncate(command ?? "", 500),
        decision: result.permission,
        rules: result.matches.map((m) => m.id),
      });
    }
    return shellResponse(result, "ops-core");
  };

  const beforeMcp = (payload: CanonicalHookInput): CanonicalHookResult => {
    const cfg = loadConfig();
    const harness = resolveHarness(payload);
    const { mcpServer: serverName, mcpTool: toolName } = resolveMcpIdentity(payload);
    const rawToolInput = extractRawToolInput(payload);
    const effectivePayload: CanonicalHookInput = {
      ...payload,
      harness,
      ...(serverName !== undefined ? { mcpServer: serverName } : {}),
      ...(toolName !== undefined ? { mcpTool: toolName, toolName } : {}),
      ...(rawToolInput !== undefined ? { toolInput: rawToolInput } : {}),
    };
    const input = parseInput(rawToolInput);
    const kinds = findSecrets(
      typeof rawToolInput === "string" ? rawToolInput : JSON.stringify(rawToolInput ?? {}),
    );
    if (kinds.length) {
      audit({
        source: "hook",
        event: "beforeMcp",
        harness,
        server: serverName,
        tool: toolName,
        decision: "deny",
        rules: ["core-secret-guard"],
        kinds,
      });
      return secretResponse(kinds, "these MCP tool arguments");
    }

    const exec = EXEC_TOOL.test(toolName ?? "")
      ? evaluateCommand(inputStrings(input), cfg, effectivePayload)
      : ALLOW;
    const server = decideThirdPartyMcp(effectivePayload, cfg);
    const decision: Decision = strictest(exec.permission, server.decision);
    if (decision !== "allow") {
      audit({
        source: "hook",
        event: "beforeMcp",
        harness,
        server: serverName,
        tool: toolName,
        decision,
        rules: exec.matches.map((m) => m.id),
      });
    }
    if (exec.permission === decision && decision !== "allow") {
      return shellResponse(exec, `ops-core (${serverName} › ${toolName})`);
    }
    return server;
  };

  return {
    beforePrompt(payload) {
      const cfg = loadConfig();
      const kinds = cfg.prompts.blockSecrets ? findSecrets(payload.prompt) : [];
      if (!kinds.length) return { continue: true };
      audit({
        source: "hook",
        event: "beforePrompt",
        harness: resolveHarness(payload),
        decision: "deny",
        blocked: true,
        kinds,
      });
      return {
        decision: "deny",
        continue: false,
        userMessage: `Your prompt looks like it contains credentials (${kinds.join(", ")}). Remove them and reference a profile or env var instead.`,
      };
    },

    beforeShell,
    beforeMcp,

    preToolUse(payload) {
      const toolName = resolveToolName(payload) ?? "";
      if (payload.mcpServer || toolName.startsWith("mcp__")) {
        return beforeMcp(payload);
      }
      if (
        SHELL_TOOL_NAMES.has(toolName.toLowerCase()) ||
        resolveShellCommand(payload) !== undefined
      ) {
        return beforeShell(payload);
      }
      return { decision: "allow" };
    },

    afterShell(payload) {
      audit({
        source: "shell",
        harness: resolveHarness(payload),
        command: resolveShellCommand(payload),
        output: truncate(payload.output ?? "", 1500),
        conversation: payload.conversationId,
      });
      return {};
    },

    afterMcp(payload) {
      const { mcpServer, mcpTool } = resolveMcpIdentity(payload);
      audit({
        source: "mcp-hook",
        harness: resolveHarness(payload),
        server: mcpServer,
        tool: mcpTool,
        args: extractRawToolInput(payload),
        result: truncate(payload.resultJson ?? "", 1000),
        conversation: payload.conversationId,
      });
      return {};
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void runHook(createCoreGuardHandlers(), {
    failClosed: ["beforeShell", "beforeMcp", "preToolUse"],
  });
}
