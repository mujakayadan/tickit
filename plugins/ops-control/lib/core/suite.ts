// GENERATED from packages/core/suite.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { opsHome } from "./config.ts";

/** Plugins that always load: the guardrails, and the control plane that turns the others back on. */
export const ALWAYS_ON: readonly string[] = ["ops-core", "ops-control"];

/** The shared read-tier hub; plugin `mcp.json` files point their read servers here. */
export const SERVE_PORT = 47821;
export const SERVE_ORIGIN = `http://127.0.0.1:${SERVE_PORT}`;
/** Harnesses or `litemcp mcp-proxy` send `Authorization: Bearer ${env:OPS_MCP_TOKEN}`. */
export const SERVE_TOKEN_ENV = "OPS_MCP_TOKEN";

export function serveTokenPath(): string {
  return join(opsHome(), "serve.token");
}

/** The bearer token the hub accepts: the environment variable if set, else `~/.ops/serve.token`. */
export function serveToken(): string | undefined {
  const fromEnv = process.env[SERVE_TOKEN_ENV]?.trim();
  if (fromEnv) return fromEnv;
  return existsSync(serveTokenPath()) ? readFileSync(serveTokenPath(), "utf8").trim() : undefined;
}

export interface ServeHealth {
  pid: number;
  port: number;
  servers: string[];
  aliases?: Record<string, string> | undefined;
}

export async function serveHealth(timeoutMs = 500): Promise<ServeHealth | undefined> {
  try {
    const res = await fetch(`${SERVE_ORIGIN}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return undefined;
    const data = (await res.json()) as Partial<ServeHealth>;
    if (
      typeof data.pid !== "number" ||
      typeof data.port !== "number" ||
      !Array.isArray(data.servers)
    ) {
      return undefined;
    }
    let aliases: Record<string, string> | undefined;
    if (data.aliases && typeof data.aliases === "object" && !Array.isArray(data.aliases)) {
      const entries = Object.entries(data.aliases).filter(
        (pair): pair is [string, string] => typeof pair[1] === "string",
      );
      if (entries.length > 0) aliases = Object.fromEntries(entries);
    }
    return {
      pid: data.pid,
      port: data.port,
      servers: data.servers,
      ...(aliases ? { aliases } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Short commit of a checkout's HEAD, read from `.git` without running git. */
export function gitHead(repoRoot: string): { branch: string | null; head: string | null } {
  const headFile = join(repoRoot, ".git", "HEAD");
  if (!existsSync(headFile)) return { branch: null, head: null };
  const head = readFileSync(headFile, "utf8").trim();
  const ref = /^ref: (refs\/heads\/(.+))$/.exec(head);
  if (!ref?.[1]) return { branch: null, head: head.slice(0, 12) };
  const refFile = join(repoRoot, ".git", ref[1]);
  const packed = join(repoRoot, ".git", "packed-refs");
  const sha = existsSync(refFile)
    ? readFileSync(refFile, "utf8").trim()
    : existsSync(packed)
      ? readFileSync(packed, "utf8")
          .split("\n")
          .find((l) => l.endsWith(` ${ref[1]}`))
          ?.split(" ")[0]
      : undefined;
  return { branch: ref[2] ?? null, head: sha ? sha.slice(0, 12) : null };
}

export interface SuitePlugin {
  name: string;
  version: string;
  path: string;
  enabled: boolean;
  provider: boolean;
}

export function suitePlugins(pluginsDir: string, disabledPlugins: string[]): SuitePlugin[] {
  if (!existsSync(pluginsDir)) return [];
  const disabled = new Set(disabledPlugins);
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter(
      (d) => d.isDirectory() && existsSync(join(pluginsDir, d.name, ".litemcp", "plugin.json")),
    )
    .map((d) => {
      const path = join(pluginsDir, d.name);
      const manifest = JSON.parse(readFileSync(join(path, ".litemcp", "plugin.json"), "utf8")) as {
        version: string;
      };
      return {
        name: d.name,
        version: manifest.version,
        path,
        enabled: ALWAYS_ON.includes(d.name) || !disabled.has(d.name),
        provider: existsSync(join(path, "provider.ts")),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
