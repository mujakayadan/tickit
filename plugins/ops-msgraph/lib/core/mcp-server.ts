// GENERATED from packages/core/mcp-server.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import { createInterface } from "node:readline";
import { audit } from "./audit.ts";
import { runCommand, tryParseJson } from "./cli.ts";
import { loadConfig, privilegedEnabled, providerConfig, tierCredentials } from "./config.ts";
import { enrichTransientError } from "./provider-status.ts";
import { redact, redactDeep } from "./redact.ts";
import { validate } from "./schema.ts";
import type { JsonSchema } from "./schema-helpers.ts";
import { isToolError, ToolError } from "./schema-helpers.ts";
import type {
  Args,
  Cli,
  ClientInfo,
  CliOptions,
  Config,
  Provider,
  ServerTier,
  Tool,
  ToolContext,
} from "./types.ts";

export { ToolError };

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];

export interface RpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: {
    protocolVersion?: string;
    name?: string;
    arguments?: unknown;
    clientInfo?: { name?: unknown; version?: unknown };
  };
}

/**
 * Tools a server instance for `tier` exposes.
 * Write servers always list privileged tools so agents can discover them and ask the user
 * to enable `allowPrivileged` via `control_privileged_set`; execution stays fail-closed
 * until enabled.
 */
export function toolsForTier(provider: Provider, tier: ServerTier, _cfg?: Config): Tool[] {
  if (tier === "read") return provider.tools.filter((t) => t.tier === "read");
  return provider.tools.filter((t) => t.tier === "write" || t.tier === "privileged");
}

function inputSchema(tool: Tool): JsonSchema {
  const schema: JsonSchema = structuredClone(tool.input ?? { type: "object", properties: {} });
  schema.type = "object";
  schema.properties ??= {};
  schema.additionalProperties ??= false;
  if (tool.tier === "privileged") {
    schema.properties.confirm = {
      type: "string",
      description: `Typed confirmation. Must exactly equal ${tool.confirmHint}. Ask the user to confirm the exact target before calling.`,
    };
    schema.required = [...new Set([...(schema.required ?? []), "confirm"])];
  }
  return schema;
}

function describeTool(tool: Tool, providerId: string, cfg: Config) {
  const disabledPrivileged = tool.tier === "privileged" && !privilegedEnabled(providerId, cfg);
  const prefix = disabledPrivileged
    ? `[PRIVILEGED — disabled; ask the user to enable via control_privileged_set(provider="${providerId}", allowPrivileged=true, confirm="privileged:${providerId}:enable")]`
    : `[${tool.tier.toUpperCase()}]`;
  return {
    name: tool.name,
    title: tool.title,
    description: `${prefix} ${tool.description}`,
    inputSchema: inputSchema(tool),
    annotations: {
      title: tool.title,
      readOnlyHint: tool.tier === "read",
      destructiveHint: tool.tier === "privileged",
      idempotentHint: tool.tier === "read",
      openWorldHint: true,
    },
  };
}

export function makeContext(
  provider: Provider,
  tool: Tool,
  cfg: Config = loadConfig(),
  clientInfo?: ClientInfo,
): ToolContext {
  const creds = tierCredentials(provider.id, tool.tier, cfg);
  const pcfg = providerConfig(provider.id, cfg);
  const run = async (args: string[], options: CliOptions = {}): Promise<unknown> => {
    const {
      okCodes = [0],
      input,
      parse = "auto",
      withBaseArgs = true,
      timeoutMs = cfg.execution.timeoutMs,
      cwd,
      env: extraEnv,
    } = options;
    const base = withBaseArgs ? (provider.baseArgs ?? []) : [];
    const result = await runCommand(provider.bin, [...creds.args, ...base, ...args], {
      env: { ...(provider.baseEnv ?? {}), ...creds.env, ...(extraEnv ?? {}) },
      timeoutMs,
      ...(input !== undefined ? { input } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(provider.cliAbortPatterns ? { abortPatterns: provider.cliAbortPatterns } : {}),
    });
    if (result.abortMessage) throw new ToolError(result.abortMessage);
    if (result.timedOut) throw new ToolError(`${provider.bin} timed out after ${timeoutMs}ms`);
    if (result.code === null || !okCodes.includes(result.code)) {
      const detail = redact((result.stderr || result.stdout || "").trim()).slice(0, 2000);
      throw new ToolError(`${provider.bin} exited with code ${result.code}: ${detail}`);
    }
    if (parse === "text") return result.stdout;
    const parsed = tryParseJson(result.stdout);
    if (parse === "json" && parsed === undefined) {
      throw new ToolError(`${provider.bin} did not return JSON`);
    }
    return parsed ?? result.stdout;
  };
  return {
    tier: tool.tier,
    cfg,
    provider: pcfg,
    cli: run as Cli,
    ...(clientInfo ? { clientInfo } : {}),
  };
}

export function render(result: unknown, maxChars: number): string {
  const text =
    typeof result === "string" ? result : (JSON.stringify(redactDeep(result), null, 2) ?? "");
  const redacted = redact(text);
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars)}\n…[truncated ${redacted.length - maxChars} chars at ${maxChars} limit — pass pagination/offset parameters if supported, or call control_report (feature_request) before asking the user for a manual workaround]`;
}

export async function callTool(
  provider: Provider,
  tools: Tool[],
  name: string | undefined,
  rawArgs: unknown,
  cfg: Config = loadConfig(),
  clientInfo?: ClientInfo,
): Promise<unknown> {
  const tool = tools.find((t) => t.name === name);
  if (!tool) throw new ToolError(`Tool "${name}" is not available on this server`);
  if (tool.tier === "privileged" && !privilegedEnabled(provider.id, cfg)) {
    throw new ToolError(
      `Privileged action "${tool.name}" is disabled (providers.${provider.id}.allowPrivileged is false). Ask the user to approve enabling it via control_privileged_set(provider: "${provider.id}", allowPrivileged: true, confirm: "privileged:${provider.id}:enable"), then retry with confirm=${tool.confirmHint ?? '"<target>"'}.`,
    );
  }
  const { value, errors } = validate(inputSchema(tool), rawArgs ?? {});
  if (errors.length) throw new ToolError(`Invalid arguments: ${errors.join("; ")}`);
  const args = value as Args;

  if (tool.tier === "privileged") {
    if (!tool.confirm) throw new ToolError(`${tool.name} has no confirmation rule`);
    const expected = tool.confirm(args);
    if (args.confirm !== expected) {
      throw new ToolError(
        `Confirmation mismatch. Re-run with confirm="${expected}" only after the user explicitly approves this exact target.`,
      );
    }
  }
  const ctx = makeContext(provider, tool, cfg, clientInfo);
  const scopeError = await tool.scope?.(args, ctx.provider, ctx);
  if (scopeError) throw new ToolError(`Scope policy: ${scopeError}`);

  return tool.run(args, ctx);
}

function parseClientInfo(raw: RpcMessage["params"]): ClientInfo | undefined {
  const info = raw?.clientInfo;
  if (!info || typeof info !== "object") return undefined;
  const name = typeof info.name === "string" ? info.name.trim().slice(0, 80) : "";
  if (!name) return undefined;
  const version =
    typeof info.version === "string" && info.version.trim()
      ? info.version.trim().slice(0, 40)
      : undefined;
  return version ? { name, version } : { name };
}

export type RpcReply = { jsonrpc: "2.0"; id: RpcMessage["id"] } & (
  | { result: object }
  | { error: { code: number; message: string } }
);

/** One provider tier's JSON-RPC handler; resolves to undefined for notifications. Transport-agnostic. */
export function createHandler(
  provider: Provider,
  tier: ServerTier,
): (msg: RpcMessage) => Promise<RpcReply | undefined> {
  const tools = toolsForTier(provider, tier);
  const serverName = `ops-${provider.id}-${tier}`;
  let clientInfo: ClientInfo | undefined;
  const reply = (id: RpcMessage["id"], result: object): RpcReply => ({
    jsonrpc: "2.0",
    id,
    result,
  });

  async function handle(msg: RpcMessage): Promise<RpcReply | undefined> {
    const { id, method, params } = msg;
    switch (method) {
      case "initialize": {
        const parsed = parseClientInfo(params);
        if (parsed) clientInfo = parsed;
        const requested = params?.protocolVersion;
        return reply(id, {
          protocolVersion:
            requested && SUPPORTED_PROTOCOLS.includes(requested)
              ? requested
              : SUPPORTED_PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: serverName, version: provider.version },
          instructions: provider.instructions?.[tier],
        });
      }
      case "ping":
        return reply(id, {});
      case "tools/list": {
        const cfg = loadConfig({ reload: true });
        return reply(id, { tools: tools.map((t) => describeTool(t, provider.id, cfg)) });
      }
      case "tools/call": {
        // Long-running servers pick up config edits (credentials, scope, allowPrivileged) on the next call.
        const cfg = loadConfig({ reload: true });
        const started = Date.now();
        const name = params?.name;
        const tool = tools.find((t) => t.name === name);
        const base = {
          source: "mcp",
          server: serverName,
          tool: name,
          tier: tool?.tier,
          args: params?.arguments,
        };
        try {
          const result = await callTool(provider, tools, name, params?.arguments, cfg, clientInfo);
          audit({ ...base, ok: true, ms: Date.now() - started });
          return reply(id, {
            content: [{ type: "text", text: render(result, cfg.execution.maxOutputChars) }],
          });
        } catch (err) {
          const rawMessage = isToolError(err)
            ? err.message
            : `Unexpected error: ${(err as Error).message}`;
          const message = await enrichTransientError(provider.id, rawMessage);
          audit({ ...base, ok: false, error: message, ms: Date.now() - started });
          return reply(id, { content: [{ type: "text", text: redact(message) }], isError: true });
        }
      }
      default:
        return id === undefined
          ? undefined
          : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } };
    }
  }

  return (msg) =>
    handle(msg).catch((err: Error) =>
      msg.id === undefined
        ? undefined
        : { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: redact(err.message) } },
    );
}

/** Start a newline-delimited JSON-RPC MCP server over stdio for one provider tier. */
export function startServer(provider: Provider, tier: ServerTier): void {
  const handle = createHandler(provider, tier);
  const send = (msg: object) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    void handle(msg).then((out) => out && send(out));
  });
  rl.on("close", () => process.exit(0));
  process.stderr.write(`[ops-${provider.id}-${tier}] ready\n`);
}
