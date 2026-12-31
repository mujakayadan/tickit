import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { createHandler, type RpcMessage } from "../packages/core/mcp-server.ts";
import { latestPluginMtimeMs } from "../packages/core/paths.ts";
import type { Provider } from "../packages/core/types.ts";
import { PLUGINS_DIR } from "./lib.ts";

export type RpcHandler = (msg: Record<string, unknown>) => Promise<unknown> | unknown;

export interface HubContext {
  suiteRoot?: string | undefined;
}

const WORKER_RPC_TIMEOUT_MS = 30_000;
const activeWorkers = new Set<() => void>();
let exitHookInstalled = false;

export function stopHubWorkers(): void {
  for (const cleanup of [...activeWorkers]) {
    cleanup();
  }
  activeWorkers.clear();
}

function registerWorkerCleanup(stop: () => void): void {
  activeWorkers.add(stop);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", stopHubWorkers);
}

class ReadWorkerBridge {
  private readonly runnerPath: string;
  private readonly getMtimeMs: () => number;
  private child: ChildProcessByStdio<Writable, Readable, null> | undefined;
  private spawnedMtimeMs = 0;
  private initialized = false;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      timer: NodeJS.Timeout;
      resolve: (msg: Record<string, unknown>) => void;
      reject: (e: Error) => void;
    }
  >();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(runnerPath: string, getMtimeMs: () => number) {
    this.runnerPath = runnerPath;
    this.getMtimeMs = getMtimeMs;
  }

  private closeChild(): void {
    const proc = this.child;
    this.child = undefined;
    this.initialized = false;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Read hub worker exited before replying"));
      this.pending.delete(id);
    }
    if (!proc) return;
    try {
      proc.stdin.end();
      proc.kill();
    } catch {
      // Worker already exited.
    }
  }

  private ensureChild(): ChildProcessByStdio<Writable, Readable, null> {
    if (this.child && !this.child.killed && this.child.exitCode === null) {
      return this.child;
    }
    const child = spawn(process.execPath, [this.runnerPath, "--tier", "read"], {
      stdio: ["pipe", "pipe", "inherit"],
      windowsHide: true,
    });
    this.child = child;
    this.spawnedMtimeMs = this.getMtimeMs();
    this.initialized = false;

    const cleanup = () => this.closeChild();
    registerWorkerCleanup(cleanup);

    const rl = createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (typeof parsed.id === "number") {
          const waiter = this.pending.get(parsed.id);
          if (waiter) {
            clearTimeout(waiter.timer);
            this.pending.delete(parsed.id);
            waiter.resolve(parsed);
          }
        }
      } catch {
        // Ignore unparseable stdout lines from worker diagnostics.
      }
    });

    child.on("exit", () => {
      activeWorkers.delete(cleanup);
      if (this.child === child) this.closeChild();
    });
    child.on("error", () => {
      activeWorkers.delete(cleanup);
      if (this.child === child) this.closeChild();
    });

    return child;
  }

  private sendRaw(
    child: ChildProcessByStdio<Writable, Readable, null>,
    msg: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const internalId = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(internalId);
        reject(new Error(`Read hub worker timed out after ${WORKER_RPC_TIMEOUT_MS}ms`));
      }, WORKER_RPC_TIMEOUT_MS);
      this.pending.set(internalId, { timer, resolve, reject });
      try {
        child.stdin.write(`${JSON.stringify({ ...msg, id: internalId })}\n`);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(internalId);
        reject(err as Error);
      }
    });
  }

  call(msg: Record<string, unknown>, checkReload = false): Promise<unknown> {
    const task = this.queue.then(async () => {
      if (checkReload && this.child && this.getMtimeMs() > this.spawnedMtimeMs) {
        this.closeChild();
      }
      const child = this.ensureChild();
      if (!this.initialized) {
        await this.sendRaw(child, {
          jsonrpc: "2.0",
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "ops-hub-bridge", version: "1.0.0" },
          },
        });
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
        );
        this.initialized = true;
      }

      if (msg.id === undefined) {
        child.stdin.write(`${JSON.stringify(msg)}\n`);
        return undefined;
      }

      const reply = await this.sendRaw(child, msg);
      return { ...reply, id: msg.id };
    });
    this.queue = task.catch(() => undefined);
    return task;
  }
}

function discoverProviderDirs(pluginsDir: string): string[] {
  if (!existsSync(pluginsDir)) return [];
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(pluginsDir, d.name, "provider.ts")))
    .map((d) => join(pluginsDir, d.name))
    .sort((a, b) => a.localeCompare(b));
}

/**
 * Build in-process JSON-RPC handlers for every provider plugin's `read` tier, keyed by `provider.id`
 * so `litemcp serve --config <suite>` mounts each at `/mcp/<provider>`.
 * Transitions transparently to a hot-reloading `run-mcp.ts --tier read` worker if plugin files change on disk.
 */
export async function buildHubHandlers(ctx?: HubContext): Promise<Record<string, RpcHandler>> {
  const pluginsDir = ctx?.suiteRoot ? join(ctx.suiteRoot, "plugins") : PLUGINS_DIR;
  const handlers: Record<string, RpcHandler> = {};

  for (const pluginDir of discoverProviderDirs(pluginsDir)) {
    const href = pathToFileURL(join(pluginDir, "provider.ts")).href;
    const mod = (await import(href)) as { default: Provider };
    const provider = mod.default;
    if (Object.hasOwn(handlers, provider.id)) {
      throw new Error(`Duplicate provider id "${provider.id}" in ${pluginDir}`);
    }
    const bootMtime = latestPluginMtimeMs(pluginDir);
    const inProcess = createHandler(provider, "read");
    const runnerPath = join(pluginDir, "lib", "core", "run-mcp.ts");
    let bridge: ReadWorkerBridge | undefined;

    handlers[provider.id] = async (msg) => {
      const method = typeof msg.method === "string" ? msg.method : undefined;
      const shouldCheckReload =
        method === "tools/list" || method === "tools/call" || method === "initialize";

      if (
        bridge ||
        (shouldCheckReload && latestPluginMtimeMs(pluginDir) > bootMtime && existsSync(runnerPath))
      ) {
        bridge ??= new ReadWorkerBridge(runnerPath, () => latestPluginMtimeMs(pluginDir));
        try {
          return await bridge.call(msg, shouldCheckReload);
        } catch (err) {
          if (msg.id === undefined) return undefined;
          return {
            jsonrpc: "2.0",
            id: msg.id,
            error: {
              code: -32603,
              message: err instanceof Error ? err.message : String(err),
            },
          };
        }
      }

      return inProcess(msg as RpcMessage);
    };
  }

  return handlers;
}

export default buildHubHandlers;
