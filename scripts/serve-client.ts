import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  statSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";
import { resolveBinary } from "../packages/core/cli.ts";
import { opsHome } from "../packages/core/config.ts";
import {
  SERVE_ORIGIN,
  SERVE_TOKEN_ENV,
  type ServeHealth,
  serveHealth,
  serveToken,
  serveTokenPath,
} from "../packages/core/suite.ts";
import { REPO_ROOT } from "./lib.ts";

const MAX_LOG = 1_000_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const serveLogPath = () => join(opsHome(), "serve.log");
export const routerMetricsPath = () => join(opsHome(), "router-metrics.jsonl");

export const DEFAULT_HUB_IDLE_TIMEOUT_MS = "14400000";
export const DEFAULT_BACKEND_IDLE_MS = "900000";

export function serveCommandArgs(
  configDir = REPO_ROOT,
  tokenFile = serveTokenPath(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const idleMs = env.OPS_HUB_IDLE_TIMEOUT_MS?.trim() || DEFAULT_HUB_IDLE_TIMEOUT_MS;
  const backendIdleMs = env.OPS_BACKEND_IDLE_MS?.trim() || DEFAULT_BACKEND_IDLE_MS;
  const args = [
    "serve",
    "--config",
    configDir,
    "--token-env",
    SERVE_TOKEN_ENV,
    "--token-file",
    tokenFile,
  ];
  if (idleMs !== "0") args.push("--idle-timeout-ms", idleMs);
  if (backendIdleMs !== "0") args.push("--backend-idle-ms", backendIdleMs);
  const provider = env.OPS_ROUTER_PROVIDER?.trim();
  if (provider) args.push("--provider", provider);
  const fallbackProvider = env.OPS_ROUTER_FALLBACK_PROVIDER?.trim();
  if (fallbackProvider) args.push("--fallback-provider", fallbackProvider);
  const cascadeThreshold = env.OPS_ROUTER_CASCADE_THRESHOLD?.trim();
  if (cascadeThreshold) args.push("--cascade-threshold", cascadeThreshold);
  const cascadeMargin = env.OPS_ROUTER_CASCADE_MARGIN?.trim();
  if (cascadeMargin) args.push("--cascade-margin", cascadeMargin);
  const baseUrl = env.OPS_ROUTER_BASE_URL?.trim();
  if (baseUrl) args.push("--base-url", baseUrl);
  const model = env.OPS_ROUTER_MODEL?.trim();
  if (model) args.push("--model", model);
  const skillMode = env.OPS_SKILL_MODE?.trim();
  if (skillMode) args.push("--skill-mode", skillMode);
  const adapterHint = env.OPS_ADAPTER_HINT?.trim();
  if (adapterHint) args.push("--adapter-hint", adapterHint);
  const metricsFile = env.OPS_ROUTER_METRICS_FILE?.trim();
  if (metricsFile !== "0") {
    args.push("--metrics-file", metricsFile || routerMetricsPath());
  }
  return args;
}

export interface HubListener {
  listening: boolean;
  pid?: number;
}

/** True when a fetch/socket error indicates the loopback read hub refused the connection (`ECONNREFUSED`). */
export function isHubConnectionRefused(error: unknown, seen = new Set<unknown>()): boolean {
  if (!error || typeof error !== "object" || seen.has(error)) {
    return typeof error === "string" && /\bECONNREFUSED\b|connection refused/i.test(error);
  }
  seen.add(error);
  const record = error as {
    code?: unknown;
    message?: unknown;
    cause?: unknown;
    errors?: unknown;
  };
  if (typeof record.code === "string" && record.code.toUpperCase() === "ECONNREFUSED") {
    return true;
  }
  if (
    typeof record.message === "string" &&
    /\bECONNREFUSED\b|connection refused/i.test(record.message)
  ) {
    return true;
  }
  if (record.cause !== undefined && isHubConnectionRefused(record.cause, seen)) {
    return true;
  }
  if (Array.isArray(record.errors)) {
    return record.errors.some((item) => isHubConnectionRefused(item, seen));
  }
  return false;
}

/** Actionable recovery message when a client gets `ECONNREFUSED` from the local read hub. */
export function formatHubUnavailableError(context: string, origin = SERVE_ORIGIN): string {
  return `Read hub unavailable at ${origin} while calling ${context} (ECONNREFUSED — the hub may have stopped after idle timeout on a resumed session). Run \`ops serve --background\` (or \`ops serve --restart\`) to start it, then retry or reconnect the read MCP server. Run \`ops status\` or \`ops doctor\` if it still fails.`;
}

/** Probe `/health` for any active HTTP listener on the read-hub port, even if non-canonical. */
export async function hubListenerPid(timeoutMs = 500): Promise<HubListener> {
  try {
    const res = await fetch(`${SERVE_ORIGIN}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    const data = (await res.json().catch(() => ({}))) as { pid?: unknown };
    return {
      listening: true,
      ...(typeof data.pid === "number" ? { pid: data.pid } : {}),
    };
  } catch {
    return { listening: false };
  }
}

async function waitForDown(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await hubListenerPid(300)).listening) return true;
    await sleep(150);
  }
  return !(await hubListenerPid(300)).listening;
}

async function waitForUp(timeoutMs: number): Promise<ServeHealth | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await serveHealth(300);
    if (health) return health;
    await sleep(150);
  }
  return undefined;
}

export async function stopServer(
  timeoutMs = 3000,
  killPid: (pid: number, signal?: NodeJS.Signals | number) => unknown = (pid, sig) =>
    process.kill(pid, sig),
): Promise<boolean> {
  const listener = await hubListenerPid();
  if (!listener.listening) return true;

  const token = serveToken();
  if (token) {
    const res = await fetch(`${SERVE_ORIGIN}/shutdown`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(1000),
    }).catch(() => undefined);
    // An explicit auth rejection means a live server rejected our token; never kill it with SIGTERM.
    if (res && (res.status === 401 || res.status === 403)) return false;
    if (await waitForDown(timeoutMs)) return true;
  }

  if (typeof listener.pid === "number" && listener.pid !== process.pid) {
    try {
      killPid(listener.pid, "SIGTERM");
    } catch {
      // Process exited or lacks permission; verify port status below.
    }
    return waitForDown(timeoutMs);
  }
  return false;
}

/** Start the shared `litemcp serve` read hub in the background if it is not already healthy. */
export async function ensureServer(timeoutMs = 6000): Promise<ServeHealth | undefined> {
  const health = await serveHealth();
  if (health) return health;

  let bin: ReturnType<typeof resolveBinary>;
  try {
    bin = resolveBinary("litemcp");
  } catch (err) {
    mkdirSync(opsHome(), { recursive: true });
    appendFileSync(
      serveLogPath(),
      `[ops-serve] ${new Date().toISOString()} ${err instanceof Error ? err.message : String(err)}\n`,
    );
    return undefined;
  }

  mkdirSync(opsHome(), { recursive: true });
  const log = serveLogPath();
  if (existsSync(log) && statSync(log).size > MAX_LOG) truncateSync(log);
  const fd = openSync(log, "a");
  try {
    spawn(bin.command, [...bin.prefixArgs, ...serveCommandArgs()], {
      cwd: REPO_ROOT,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    }).unref();
  } finally {
    closeSync(fd);
  }
  return waitForUp(timeoutMs);
}
