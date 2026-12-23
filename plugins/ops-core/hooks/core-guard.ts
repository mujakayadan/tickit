import { audit } from "../lib/core/audit.ts";
import { loadConfig } from "../lib/core/config.ts";
import { runHook } from "../lib/core/hook-runtime.ts";
import {
  decideThirdPartyMcp,
  evaluateShell,
  type ShellEvaluation,
  shellResponse,
  strictest,
} from "../lib/core/policy.ts";
import { findSecrets, truncate } from "../lib/core/redact.ts";
import type {
  CanonicalHookInput,
  CanonicalHookResult,
  Config,
  Decision,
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

runHook(
  {
    beforePrompt(payload) {
      const cfg = loadConfig();
      const kinds = cfg.prompts.blockSecrets ? findSecrets(payload.prompt) : [];
      if (!kinds.length) return { continue: true };
      audit({ source: "hook", event: "beforePrompt", blocked: true, kinds });
      return {
        decision: "deny",
        continue: false,
        userMessage: `Your prompt looks like it contains credentials (${kinds.join(", ")}). Remove them and reference a profile or env var instead.`,
      };
    },

    beforeShell(payload) {
      const kinds = findSecrets(payload.command);
      if (kinds.length) return secretResponse(kinds, "this command");
      const result = evaluateCommand(payload.command, loadConfig(), payload);
      if (result.permission !== "allow") {
        audit({
          source: "hook",
          event: "beforeShell",
          harness: payload.harness,
          command: truncate(payload.command ?? "", 500),
          decision: result.permission,
          rules: result.matches.map((m) => m.id),
        });
      }
      return shellResponse(result, "ops-core");
    },

    beforeMcp(payload) {
      const cfg = loadConfig();
      const serverName = payload.mcpServer;
      const toolName = payload.mcpTool ?? payload.toolName;
      const input = parseInput(payload.toolInput);
      const kinds = findSecrets(
        typeof payload.toolInput === "string"
          ? payload.toolInput
          : JSON.stringify(payload.toolInput ?? {}),
      );
      if (kinds.length) return secretResponse(kinds, "these MCP tool arguments");

      const exec = EXEC_TOOL.test(toolName ?? "")
        ? evaluateCommand(inputStrings(input), cfg, payload)
        : ALLOW;
      const server = decideThirdPartyMcp(payload, cfg);
      const decision: Decision = strictest(exec.permission, server.decision);
      if (decision !== "allow") {
        audit({
          source: "hook",
          event: "beforeMcp",
          harness: payload.harness,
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
    },

    afterShell(payload) {
      audit({
        source: "shell",
        harness: payload.harness,
        command: payload.command,
        output: truncate(payload.output ?? "", 1500),
        conversation: payload.conversationId,
      });
      return {};
    },

    afterMcp(payload) {
      audit({
        source: "mcp-hook",
        harness: payload.harness,
        server: payload.mcpServer,
        tool: payload.mcpTool ?? payload.toolName,
        args: payload.toolInput,
        result: truncate(payload.resultJson ?? "", 1000),
        conversation: payload.conversationId,
      });
      return {};
    },
  },
  { failClosed: ["beforeShell", "beforeMcp"] },
);
