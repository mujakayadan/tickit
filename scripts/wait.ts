/**
 * Event-driven waiters for CI checks, deployments, and local litemcp hub events.
 * Designed to run as a single background command so agents wake once on completion
 * instead of chaining polling timers.
 */
import { spawnSync } from "node:child_process";
import { type FSWatcher, mkdirSync, watch } from "node:fs";
import { dirname } from "node:path";
import { resolveBinary } from "../packages/core/cli.ts";
import { SERVE_ORIGIN, serveToken } from "../packages/core/suite.ts";
import {
  type ListReportsResult,
  listReports,
  REPORT_SUBMITTED_TOPIC,
  reportsPath,
} from "../plugins/ops-control/reports.ts";
import { formatHubUnavailableError, isHubConnectionRefused } from "./serve-client.ts";

export const DEFAULT_WAIT_TIMEOUT_SEC = 900;
export const DEFAULT_WAIT_INTERVAL_SEC = 10;
export const DEFAULT_PASS_SETTLE_SEC = 10;
export const MAX_BACKOFF_INTERVAL_SEC = 30;
export const DEFAULT_REPORT_DEBOUNCE_SEC = 15;
export const MAX_REPORT_COALESCE_SEC = 60;
const PR_REF_RE = /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]*)$/;

export const WAIT_USAGE = `ops wait — event-driven waiters for CI checks, deployments, and hub events

  ops wait pr <owner/repo>#<n> | --repo <owner/repo> --pr <n> [--run-id <id>] [--settle <sec>] [--pass-settle <sec>] [--min-checks <n>] [--timeout <sec>] [--interval <sec>] [--no-fail-fast] [--json]
  ops wait run <owner/repo> <run-id> [--settle <sec>] [--timeout <sec>] [--interval <sec>] [--no-fail-fast] [--json]
  ops wait vercel <deployment-id-or-url> [--timeout <sec>] [--interval <sec>] [--json]
  ops wait do <app-id> [--deployment <id>] [--timeout <sec>] [--interval <sec>] [--json]
  ops wait reports [--debounce <sec>] [--timeout <sec>] [--json]
  ops wait event --topic <pattern> [--after-seq <n>] [--timeout <sec>] [--json]
  ops wait publish --topic <topic> [--source <src>] [--payload <json>]

Aliases:
  ops github pr-wait <owner/repo>#<n> [options]
  ops vercel deploy-wait <deployment-id-or-url> [options]
  ops do deploy-wait <app-id> [options]
  ops reports watch [--debounce <sec>] [--timeout <sec>] [--json]

Exit codes:
  0    completed / passed / ready
  1    failed check or deployment
  124  timed out before reaching a terminal state`;

export interface PrCheck {
  name: string;
  state: string;
  bucket: string;
  workflow?: string;
  link?: string;
}

export interface WaitDeps {
  hubOrigin?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  sleepMs?: (ms: number, signal?: AbortSignal) => Promise<void>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  fetchPrChecks?: (repo: string, number: number) => Promise<PrCheck[]>;
  fetchPrMergeState?: (
    repo: string,
    number: number,
  ) => Promise<{ mergeable?: string | undefined; mergeStateStatus?: string | undefined } | null>;
  fetchRunChecks?: (repo: string, runId: string) => Promise<PrCheck[]>;
  fetchVercelDeployment?: (idOrUrl: string) => Promise<Record<string, unknown>>;
  fetchDoDeployments?: (appId: string) => Promise<Array<Record<string, unknown>>>;
}

export function parsePrRef(raw: string): { repo: string; number: number } {
  const m = PR_REF_RE.exec(raw.trim());
  if (!m?.[1] || !m[2]) {
    throw new Error(`Invalid PR reference "${raw}". Expected <owner>/<repo>#<number>.`);
  }
  return { repo: m[1], number: Number(m[2]) };
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function authHeaders(token: string | undefined): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/** Call a read-tier MCP tool through the local litemcp HTTP hub. */
export async function callHubTool<T = unknown>(
  server: string,
  toolName: string,
  args: Record<string, unknown>,
  deps: Pick<WaitDeps, "hubOrigin" | "token" | "fetchImpl"> = {},
): Promise<T> {
  const origin = deps.hubOrigin ?? SERVE_ORIGIN;
  const token = deps.token ?? serveToken();
  const fetchFn = deps.fetchImpl ?? fetch;
  if (!token) {
    throw new Error("Hub token unavailable (run `ops serve --background` or `ops install`).");
  }
  let res: Response;
  try {
    res = await fetchFn(`${origin}/mcp/${server}`, {
      method: "POST",
      headers: {
        ...authHeaders(token),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    if (isHubConnectionRefused(err)) {
      throw new Error(formatHubUnavailableError(`${server}/${toolName}`, origin), { cause: err });
    }
    throw err;
  }
  if (!res.ok) {
    throw new Error(`Hub ${server}/${toolName} returned HTTP ${res.status}`);
  }
  const rpc = (await res.json()) as {
    error?: { message?: string };
    result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
  };
  if (rpc.error) {
    throw new Error(rpc.error.message ?? `RPC error from ${server}/${toolName}`);
  }
  const text = rpc.result?.content?.find((c) => typeof c.text === "string")?.text ?? "";
  if (rpc.result?.isError) {
    throw new Error(text || `${toolName} failed`);
  }
  if (!text.trim()) return {} as T;
  return JSON.parse(text) as T;
}

/** Best-effort publish of a terminal event onto the local litemcp EventBus. */
export async function publishHubEvent(
  topic: string,
  payload: Record<string, unknown>,
  source = "ops-wait",
  deps: Pick<WaitDeps, "hubOrigin" | "token" | "fetchImpl"> = {},
): Promise<Record<string, unknown> | null> {
  const origin = deps.hubOrigin ?? SERVE_ORIGIN;
  const token = deps.token ?? serveToken();
  const fetchFn = deps.fetchImpl ?? fetch;
  if (!token) return null;
  try {
    const res = await fetchFn(`${origin}/events`, {
      method: "POST",
      headers: {
        ...authHeaders(token),
        "content-type": "application/json",
      },
      body: JSON.stringify({ topic, source, payload }),
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface SseWakeHandle {
  waitForWake(ms: number): Promise<boolean>;
  close(): void;
}

/**
 * Subscribe to the hub SSE stream so pushed webhook/relay events wake the waiter immediately;
 * degrades silently to normal sleep when the hub is absent or does not expose /events/stream.
 */
function startSseWakeSubscription(
  topicFilter: string,
  deps: Pick<WaitDeps, "hubOrigin" | "token" | "fetchImpl" | "sleepMs">,
): SseWakeHandle {
  const origin = deps.hubOrigin ?? SERVE_ORIGIN;
  const token = deps.token ?? serveToken();
  const fetchFn = deps.fetchImpl ?? fetch;
  const sleepFn = deps.sleepMs ?? abortableSleep;

  const streamAbort = new AbortController();
  let wakeController: AbortController | undefined;
  let pendingWake = false;

  const triggerWake = (): void => {
    pendingWake = true;
    wakeController?.abort();
  };

  if (token) {
    void (async () => {
      try {
        const res = await fetchFn(
          `${origin}/events/stream?topic=${encodeURIComponent(topicFilter)}`,
          {
            headers: {
              ...authHeaders(token),
              accept: "text/event-stream",
            },
            signal: streamAbort.signal,
          },
        );
        if (!res.ok || !res.body) return;
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!streamAbort.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            if (frame.includes("data:")) {
              triggerWake();
            }
          }
        }
      } catch {
        // Hub absent, older hub without /events/stream, or closed cleanly.
      }
    })();
  }

  return {
    async waitForWake(ms: number): Promise<boolean> {
      if (pendingWake) {
        pendingWake = false;
        return true;
      }
      const ac = new AbortController();
      wakeController = ac;
      try {
        await sleepFn(ms, ac.signal);
      } finally {
        if (wakeController === ac) wakeController = undefined;
      }
      if (pendingWake) {
        pendingWake = false;
        return true;
      }
      return false;
    },
    close(): void {
      streamAbort.abort();
      wakeController?.abort();
    },
  };
}

function fallbackGhPrChecks(repo: string, number: number): PrCheck[] {
  const gh = resolveBinary("gh");
  const result = spawnSync(
    gh.command,
    [
      ...gh.prefixArgs,
      "pr",
      "checks",
      String(number),
      "-R",
      repo,
      "--json",
      "name,state,bucket,workflow,link",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (result.status !== 0 && result.status !== 1 && result.status !== 8) {
    throw new Error(result.stderr?.trim() || `gh pr checks exited ${result.status}`);
  }
  const text = result.stdout.trim();
  return text.startsWith("[") ? (JSON.parse(text) as PrCheck[]) : [];
}

export interface PrWaitSummary {
  status: "pass" | "fail" | "conflicting" | "timeout";
  repo: string;
  number: number;
  elapsedSec: number;
  mergeable?: string | undefined;
  mergeStateStatus?: string | undefined;
  counts: { total: number; pass: number; fail: number; pending: number; skipping: number };
  failed: PrCheck[];
  checks: PrCheck[];
}

export function summarizeChecks(checks: PrCheck[]): {
  total: number;
  pass: number;
  fail: number;
  pending: number;
  skipping: number;
  failed: PrCheck[];
} {
  let pass = 0;
  let fail = 0;
  let pending = 0;
  let skipping = 0;
  const failed: PrCheck[] = [];

  for (const check of checks) {
    const bucket = (check.bucket ?? "").toLowerCase();
    if (bucket === "pass") pass += 1;
    else if (bucket === "skipping") skipping += 1;
    else if (bucket === "fail" || bucket === "cancel") {
      fail += 1;
      failed.push(check);
    } else {
      pending += 1;
    }
  }
  return { total: checks.length, pass, fail, pending, skipping, failed };
}

function mapJobToCheck(job: {
  name?: string | undefined;
  status?: string | undefined;
  conclusion?: string | null | undefined;
  html_url?: string | undefined;
  url?: string | undefined;
}): PrCheck {
  const status = (job.status ?? "").toLowerCase();
  const conclusion = (job.conclusion ?? "").toLowerCase();
  let bucket = "pending";
  let state = (job.conclusion || job.status || "PENDING").toUpperCase();
  if (status === "completed") {
    if (conclusion === "success") bucket = "pass";
    else if (conclusion === "skipped" || conclusion === "neutral") bucket = "skipping";
    else if (conclusion === "cancelled") bucket = "cancel";
    else bucket = "fail";
    state = (conclusion || "COMPLETED").toUpperCase();
  }
  const link = job.html_url ?? job.url;
  return {
    name: job.name ?? "job",
    state,
    bucket,
    ...(link ? { link } : {}),
  };
}

function fallbackGhRunChecks(repo: string, runId: string): PrCheck[] {
  const gh = resolveBinary("gh");
  const result = spawnSync(
    gh.command,
    [...gh.prefixArgs, "run", "view", runId, "-R", repo, "--json", "status,conclusion,jobs,url"],
    { encoding: "utf8", windowsHide: true },
  );
  if (result.status !== 0) {
    throw new Error(result.stderr?.trim() || `gh run view exited ${result.status}`);
  }
  const parsed = JSON.parse(result.stdout.trim() || "{}") as {
    status?: string;
    conclusion?: string | null;
    url?: string;
    jobs?: Array<{
      name?: string;
      status?: string;
      conclusion?: string | null;
      url?: string;
    }>;
  };
  if (Array.isArray(parsed.jobs) && parsed.jobs.length > 0) {
    return parsed.jobs.map(mapJobToCheck);
  }
  return [
    mapJobToCheck({
      name: `run ${runId}`,
      status: parsed.status,
      conclusion: parsed.conclusion,
      url: parsed.url,
    }),
  ];
}

function fallbackGhPrMergeState(
  repo: string,
  number: number,
): { mergeable?: string | undefined; mergeStateStatus?: string | undefined } | null {
  const gh = resolveBinary("gh");
  const result = spawnSync(
    gh.command,
    [
      ...gh.prefixArgs,
      "pr",
      "view",
      String(number),
      "-R",
      repo,
      "--json",
      "mergeable,mergeStateStatus",
    ],
    { encoding: "utf8", windowsHide: true },
  );
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout.trim() || "{}") as {
      mergeable?: string;
      mergeStateStatus?: string;
    };
    return {
      mergeable: parsed.mergeable,
      mergeStateStatus: parsed.mergeStateStatus,
    };
  } catch {
    return null;
  }
}

function isConflictingMergeState(
  state: { mergeable?: string | undefined; mergeStateStatus?: string | undefined } | null,
): boolean {
  if (!state) return false;
  return (
    (state.mergeable ?? "").toUpperCase() === "CONFLICTING" ||
    (state.mergeStateStatus ?? "").toUpperCase() === "DIRTY"
  );
}

export async function waitForPrChecks(
  options: {
    repo: string;
    number: number;
    runId?: string | undefined;
    settleSec?: number | undefined;
    passSettleSec?: number | undefined;
    minChecks?: number | undefined;
    timeoutSec?: number | undefined;
    intervalSec?: number | undefined;
    failFast?: boolean | undefined;
    json?: boolean | undefined;
  },
  deps: WaitDeps = {},
): Promise<{ exitCode: number; summary: PrWaitSummary }> {
  const timeoutSec = Math.max(1, options.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC);
  const baseIntervalSec = Math.max(1, options.intervalSec ?? DEFAULT_WAIT_INTERVAL_SEC);
  const settleSec = Math.max(0, options.settleSec ?? 0);
  const passSettleSec = Math.max(0, options.passSettleSec ?? 0);
  const minChecks = Math.max(1, options.minChecks ?? 1);
  const failFast = options.failFast ?? true;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const sleepFn = deps.sleepMs ?? abortableSleep;
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  const fetchRunChecks =
    deps.fetchRunChecks ??
    (async (repo: string, runId: string): Promise<PrCheck[]> => {
      try {
        const res = await callHubTool<{
          jobs?: Array<{
            name?: string;
            status?: string;
            conclusion?: string | null;
            html_url?: string;
          }>;
        }>("github", "github_api_get", { path: `repos/${repo}/actions/runs/${runId}/jobs` }, deps);
        if (Array.isArray(res.jobs) && res.jobs.length > 0) {
          return res.jobs.map(mapJobToCheck);
        }
      } catch {
        // Fall through to gh CLI.
      }
      return fallbackGhRunChecks(repo, runId);
    });

  const fetchChecks =
    options.runId !== undefined
      ? (repo: string) => fetchRunChecks(repo, options.runId as string)
      : (deps.fetchPrChecks ??
        (async (repo: string, number: number): Promise<PrCheck[]> => {
          try {
            return await callHubTool<PrCheck[]>(
              "github",
              "github_pr_checks",
              { repo, number },
              deps,
            );
          } catch {
            return fallbackGhPrChecks(repo, number);
          }
        }));

  const fetchPrMergeState =
    deps.fetchPrMergeState ??
    (deps.fetchPrChecks
      ? async () => null
      : async (repo: string, number: number) => {
          try {
            const view = await callHubTool<{
              mergeable?: string;
              mergeStateStatus?: string;
            }>("github", "github_pr_view", { repo, number }, deps);
            return {
              mergeable: view.mergeable,
              mergeStateStatus: view.mergeStateStatus,
            };
          } catch {
            return fallbackGhPrMergeState(repo, number);
          }
        });

  if (settleSec > 0) {
    await sleepFn(settleSec * 1000);
  }

  const startedAt = nowMs();
  const deadline = startedAt + timeoutSec * 1000;
  const sse = startSseWakeSubscription("github.*", deps);
  let currentIntervalSec = baseIntervalSec;
  let lastChecks: PrCheck[] = [];
  let lastMergeState: {
    mergeable?: string | undefined;
    mergeStateStatus?: string | undefined;
  } | null = null;
  let lastProgressKey = "";
  let greenSignature: string | null = null;
  let greenSinceMs: number | null = null;

  const emit = async (status: PrWaitSummary["status"], exitCode: number) => {
    const counts = summarizeChecks(lastChecks);
    const summary: PrWaitSummary = {
      status,
      repo: options.repo,
      number: options.number,
      elapsedSec: Math.max(0, Math.round((nowMs() - startedAt) / 1000)),
      ...(lastMergeState?.mergeable ? { mergeable: lastMergeState.mergeable } : {}),
      ...(lastMergeState?.mergeStateStatus
        ? { mergeStateStatus: lastMergeState.mergeStateStatus }
        : {}),
      counts: {
        total: counts.total,
        pass: counts.pass,
        fail: counts.fail,
        pending: counts.pending,
        skipping: counts.skipping,
      },
      failed: counts.failed,
      checks: lastChecks,
    };

    const topic =
      status === "pass"
        ? "github.pr.checks.passed"
        : status === "conflicting"
          ? "github.pr.checks.conflicting"
          : status === "fail"
            ? "github.pr.checks.failed"
            : "github.pr.checks.timeout";
    await publishHubEvent(
      topic,
      {
        repo: options.repo,
        number: options.number,
        status,
        counts: summary.counts,
      },
      "ops-wait",
      deps,
    );

    if (options.json) {
      stdout(JSON.stringify(summary, null, 2));
    } else if (status === "pass") {
      stdout(
        `PASS ${options.repo}#${options.number}: ${counts.pass}/${counts.total} checks passed (${summary.elapsedSec}s)`,
      );
    } else if (status === "conflicting") {
      stdout(
        `CONFLICT ${options.repo}#${options.number}: mergeable=${lastMergeState?.mergeable ?? "UNKNOWN"} mergeStateStatus=${lastMergeState?.mergeStateStatus ?? "UNKNOWN"} (${summary.elapsedSec}s) — resolve merge conflicts so pull_request workflows can run.`,
      );
    } else if (status === "fail") {
      stdout(
        `FAIL ${options.repo}#${options.number}: ${counts.fail} failed, ${counts.pass} passed, ${counts.pending} pending (${summary.elapsedSec}s)`,
      );
      for (const f of counts.failed) {
        stdout(`  - ${f.name} [${f.state}]${f.link ? ` ${f.link}` : ""}`);
      }
    } else {
      stdout(
        `TIMEOUT ${options.repo}#${options.number} after ${summary.elapsedSec}s (${counts.pass} pass, ${counts.fail} fail, ${counts.pending} pending)`,
      );
    }
    return { exitCode, summary };
  };

  try {
    while (true) {
      lastChecks = await fetchChecks(options.repo, options.number);
      const counts = summarizeChecks(lastChecks);
      const progressKey = `${counts.pass}/${counts.fail}/${counts.pending}/${counts.total}`;
      if (progressKey !== lastProgressKey) {
        lastProgressKey = progressKey;
        stderr(
          `[ops-wait] ${options.repo}#${options.number}: ${counts.pass} pass, ${counts.fail} fail, ${counts.pending} pending (${counts.total} total)`,
        );
      }

      if (options.runId === undefined) {
        lastMergeState = await fetchPrMergeState(options.repo, options.number);
        if (isConflictingMergeState(lastMergeState)) {
          return await emit("conflicting", 1);
        }
      }

      if (counts.fail > 0 && (failFast || counts.pending === 0)) {
        return await emit("fail", 1);
      }
      if (counts.total >= minChecks && counts.pending === 0 && counts.fail === 0) {
        if (passSettleSec <= 0) {
          return await emit("pass", 0);
        }
        const sig = lastChecks
          .map((c) => `${c.name}:${c.bucket}:${c.state}`)
          .sort()
          .join("|");
        const now = nowMs();
        if (greenSignature !== sig || greenSinceMs === null) {
          greenSignature = sig;
          greenSinceMs = now;
          stderr(
            `[ops-wait] ${options.repo}#${options.number}: ${counts.pass}/${counts.total} green; confirming for ${passSettleSec}s in case delayed checks register`,
          );
        } else if (now - greenSinceMs >= passSettleSec * 1000) {
          return await emit("pass", 0);
        }
        const remainingMs = deadline - now;
        if (remainingMs <= 0) {
          return await emit("pass", 0);
        }
        const settleRemainingMs = Math.max(1, passSettleSec * 1000 - (now - greenSinceMs));
        await sleepFn(Math.min(remainingMs, settleRemainingMs));
        continue;
      }
      greenSignature = null;
      greenSinceMs = null;

      const remainingMs = deadline - nowMs();
      if (remainingMs <= 0) {
        return await emit("timeout", 124);
      }

      const wokeByEvent = await sse.waitForWake(Math.min(remainingMs, currentIntervalSec * 1000));
      currentIntervalSec = wokeByEvent
        ? baseIntervalSec
        : Math.min(MAX_BACKOFF_INTERVAL_SEC, Math.round(currentIntervalSec * 1.5));
    }
  } finally {
    sse.close();
  }
}

export async function waitForVercelDeployment(
  options: {
    idOrUrl: string;
    timeoutSec?: number | undefined;
    intervalSec?: number | undefined;
    json?: boolean | undefined;
  },
  deps: WaitDeps = {},
): Promise<number> {
  const timeoutSec = Math.max(1, options.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC);
  const baseIntervalSec = Math.max(1, options.intervalSec ?? DEFAULT_WAIT_INTERVAL_SEC);
  const nowMs = deps.nowMs ?? (() => Date.now());
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const fetchDep =
    deps.fetchVercelDeployment ??
    ((idOrUrl: string) =>
      callHubTool<Record<string, unknown>>(
        "vercel",
        "vercel_deployment_get",
        { deployment: idOrUrl },
        deps,
      ));

  const startedAt = nowMs();
  const deadline = startedAt + timeoutSec * 1000;
  const sse = startSseWakeSubscription("vercel.*", deps);
  let intervalSec = baseIntervalSec;
  let lastState = "";

  try {
    while (true) {
      const dep = await fetchDep(options.idOrUrl);
      const state = String(dep.readyState ?? dep.state ?? "UNKNOWN").toUpperCase();
      if (state !== lastState) {
        lastState = state;
        stderr(`[ops-wait] vercel ${options.idOrUrl}: ${state}`);
      }
      if (state === "READY" || state === "ERROR" || state === "CANCELED") {
        const elapsedSec = Math.max(0, Math.round((nowMs() - startedAt) / 1000));
        await publishHubEvent(
          "vercel.deployment.terminal",
          { idOrUrl: options.idOrUrl, state, url: dep.url ?? null },
          "ops-wait",
          deps,
        );
        if (options.json) {
          stdout(JSON.stringify({ status: state, elapsedSec, deployment: dep }, null, 2));
        } else {
          stdout(`${state} vercel ${options.idOrUrl} (${elapsedSec}s)`);
        }
        return state === "READY" ? 0 : 1;
      }
      const remainingMs = deadline - nowMs();
      if (remainingMs <= 0) {
        if (options.json) {
          stdout(
            JSON.stringify({ status: "TIMEOUT", idOrUrl: options.idOrUrl, lastState }, null, 2),
          );
        } else {
          stdout(`TIMEOUT vercel ${options.idOrUrl} (last state: ${lastState})`);
        }
        return 124;
      }
      const woke = await sse.waitForWake(Math.min(remainingMs, intervalSec * 1000));
      intervalSec = woke
        ? baseIntervalSec
        : Math.min(MAX_BACKOFF_INTERVAL_SEC, Math.round(intervalSec * 1.5));
    }
  } finally {
    sse.close();
  }
}

export async function waitForDoDeployment(
  options: {
    appId: string;
    deploymentId?: string | undefined;
    timeoutSec?: number | undefined;
    intervalSec?: number | undefined;
    json?: boolean | undefined;
  },
  deps: WaitDeps = {},
): Promise<number> {
  const timeoutSec = Math.max(1, options.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC);
  const baseIntervalSec = Math.max(1, options.intervalSec ?? DEFAULT_WAIT_INTERVAL_SEC);
  const nowMs = deps.nowMs ?? (() => Date.now());
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const fetchDeps =
    deps.fetchDoDeployments ??
    (async (appId: string) => {
      const res = await callHubTool<
        Array<Record<string, unknown>> | { deployments?: Array<Record<string, unknown>> }
      >("digitalocean", "digitalocean_app_deployments", { appId }, deps);
      return Array.isArray(res) ? res : (res.deployments ?? []);
    });

  const startedAt = nowMs();
  const deadline = startedAt + timeoutSec * 1000;
  const sse = startSseWakeSubscription("digitalocean.*", deps);
  let intervalSec = baseIntervalSec;
  let lastPhase = "";

  try {
    while (true) {
      const list = await fetchDeps(options.appId);
      const target = options.deploymentId
        ? list.find((d) => String(d.id ?? "") === options.deploymentId)
        : list[0];
      const phase = String(target?.phase ?? "UNKNOWN").toUpperCase();
      if (phase !== lastPhase) {
        lastPhase = phase;
        stderr(`[ops-wait] digitalocean app ${options.appId}: ${phase}`);
      }
      if (
        phase === "ACTIVE" ||
        phase === "ERROR" ||
        phase === "CANCELED" ||
        phase === "SUPERSEDED"
      ) {
        const elapsedSec = Math.max(0, Math.round((nowMs() - startedAt) / 1000));
        await publishHubEvent(
          "digitalocean.deployment.terminal",
          { appId: options.appId, deploymentId: target?.id ?? null, phase },
          "ops-wait",
          deps,
        );
        if (options.json) {
          stdout(
            JSON.stringify({ status: phase, elapsedSec, deployment: target ?? null }, null, 2),
          );
        } else {
          stdout(`${phase} digitalocean app ${options.appId} (${elapsedSec}s)`);
        }
        return phase === "ACTIVE" ? 0 : 1;
      }
      const remainingMs = deadline - nowMs();
      if (remainingMs <= 0) {
        if (options.json) {
          stdout(JSON.stringify({ status: "TIMEOUT", appId: options.appId, lastPhase }, null, 2));
        } else {
          stdout(`TIMEOUT digitalocean app ${options.appId} (last phase: ${lastPhase})`);
        }
        return 124;
      }
      const woke = await sse.waitForWake(Math.min(remainingMs, intervalSec * 1000));
      intervalSec = woke
        ? baseIntervalSec
        : Math.min(MAX_BACKOFF_INTERVAL_SEC, Math.round(intervalSec * 1.5));
    }
  } finally {
    sse.close();
  }
}

export async function waitForHubEvent(
  options: {
    topic: string;
    afterSeq?: number | undefined;
    timeoutSec?: number | undefined;
    json?: boolean | undefined;
  },
  deps: WaitDeps = {},
): Promise<number> {
  const origin = deps.hubOrigin ?? SERVE_ORIGIN;
  const token = deps.token ?? serveToken();
  const fetchFn = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  if (!token) {
    throw new Error("Hub token unavailable (run `ops serve --background` or `ops install`).");
  }

  const timeoutSec = Math.max(1, options.timeoutSec ?? DEFAULT_WAIT_TIMEOUT_SEC);
  const deadline = nowMs() + timeoutSec * 1000;
  let afterSeq = options.afterSeq;

  while (true) {
    const remainingMs = deadline - nowMs();
    if (remainingMs <= 0) {
      if (options.json) stdout(JSON.stringify({ matched: false, topic: options.topic }, null, 2));
      else stdout(`TIMEOUT waiting for event "${options.topic}"`);
      return 124;
    }
    const chunkMs = Math.min(60_000, Math.max(100, remainingMs));
    const url = new URL(`${origin}/events/wait`);
    url.searchParams.set("topic", options.topic);
    url.searchParams.set("timeoutMs", String(chunkMs));
    if (afterSeq !== undefined) url.searchParams.set("afterSeq", String(afterSeq));

    let res: Response;
    try {
      res = await fetchFn(url.toString(), {
        headers: authHeaders(token),
        signal: AbortSignal.timeout(chunkMs + 5_000),
      });
    } catch (err) {
      if (isHubConnectionRefused(err)) {
        throw new Error(formatHubUnavailableError("/events/wait", origin), { cause: err });
      }
      throw err;
    }
    if (!res.ok) {
      throw new Error(`Hub /events/wait returned HTTP ${res.status}`);
    }
    const body = (await res.json()) as {
      matched?: boolean;
      lastSeq?: number;
      event?: Record<string, unknown>;
    };
    if (body.matched && body.event) {
      if (options.json) stdout(JSON.stringify(body.event, null, 2));
      else
        stdout(
          `EVENT ${String(body.event.topic ?? options.topic)} #${String(body.event.seq ?? "")}`,
        );
      return 0;
    }
    if (typeof body.lastSeq === "number" && afterSeq === undefined) {
      afterSeq = body.lastSeq;
    }
  }
}

export interface ReportWatchDeps extends WaitDeps {
  listOpenReports?: (() => ListReportsResult) | undefined;
  watchDir?: string | undefined;
  disableFsWatch?: boolean | undefined;
}

function openReportSignature(res: ListReportsResult): string {
  return res.reports.map((r) => `${r.id}:${r.occurrences}:${r.updatedAt}`).join("|");
}

function newestReportTimestampMs(res: ListReportsResult): number {
  let newest = 0;
  for (const r of res.reports) {
    const ts = Date.parse(r.updatedAt);
    if (!Number.isNaN(ts) && ts > newest) newest = ts;
  }
  return newest;
}

/**
 * Event-driven queue consumer for `ops reports watch` / `ops wait reports`.
 * - Drains existing open reports immediately (coalescing only if the newest item arrived within debounceSec).
 * - When open count is 0, blocks at 0% CPU on both local hub `/events/wait` (`control.report.submitted`)
 *   and `fs.watch` on `~/.ops/feedback/` with no polling loop or empty-queue LLM wakeups.
 * - Coalesces bursty multi-report submissions across `debounceSec` (up to `MAX_REPORT_COALESCE_SEC`)
 *   so simultaneous reports from one turn batch into a single triage wakeup.
 */
export async function waitForOpenReports(
  options: {
    debounceSec?: number | undefined;
    timeoutSec?: number | undefined;
    json?: boolean | undefined;
  } = {},
  deps: ReportWatchDeps = {},
): Promise<number> {
  const origin = deps.hubOrigin ?? SERVE_ORIGIN;
  const token = deps.token ?? serveToken();
  const fetchFn = deps.fetchImpl ?? fetch;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const sleepFn = deps.sleepMs ?? abortableSleep;
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const readOpen = deps.listOpenReports ?? (() => listReports({ status: "open", limit: 100 }));

  const debounceMs = Math.max(0, (options.debounceSec ?? DEFAULT_REPORT_DEBOUNCE_SEC) * 1000);
  const maxCoalesceMs = Math.max(debounceMs, MAX_REPORT_COALESCE_SEC * 1000);
  const startedAt = nowMs();
  const deadline =
    options.timeoutSec !== undefined && options.timeoutSec > 0
      ? startedAt + options.timeoutSec * 1000
      : Number.POSITIVE_INFINITY;

  let wakeAc: AbortController | undefined;
  let fsTriggered = false;
  let watcher: FSWatcher | undefined;
  let afterSeq: number | undefined;

  const signalFsWake = (): void => {
    fsTriggered = true;
    wakeAc?.abort();
  };

  if (!deps.disableFsWatch) {
    const dir = deps.watchDir ?? dirname(reportsPath());
    try {
      mkdirSync(dir, { recursive: true });
      watcher = watch(dir, (_eventType, filename) => {
        if (!filename || filename.startsWith("reports.json")) {
          signalFsWake();
        }
      });
      watcher.on("error", () => {
        // Ignore transient directory watch errors; hub /events/wait remains active.
      });
    } catch {
      // Directory watch unavailable in restricted sandbox; rely on hub /events/wait.
    }
  }

  const waitNextSignal = async (maxWaitMs: number): Promise<void> => {
    if (maxWaitMs <= 0) return;
    if (fsTriggered) {
      fsTriggered = false;
      return;
    }
    const ac = new AbortController();
    wakeAc = ac;
    try {
      if (token) {
        const chunkMs = Math.min(60_000, Math.max(50, maxWaitMs));
        const url = new URL(`${origin}/events/wait`);
        url.searchParams.set("topic", REPORT_SUBMITTED_TOPIC);
        url.searchParams.set("timeoutMs", String(chunkMs));
        if (afterSeq !== undefined) url.searchParams.set("afterSeq", String(afterSeq));
        const timeoutSignal = AbortSignal.timeout(chunkMs + 5_000);
        const combinedSignal = AbortSignal.any([ac.signal, timeoutSignal]);
        try {
          const res = await fetchFn(url.toString(), {
            headers: authHeaders(token),
            signal: combinedSignal,
          });
          if (res.ok) {
            const body = (await res.json()) as {
              matched?: boolean;
              lastSeq?: number;
              event?: { seq?: number };
            };
            if (typeof body.event?.seq === "number") {
              afterSeq = body.event.seq;
            } else if (typeof body.lastSeq === "number" && afterSeq === undefined) {
              afterSeq = body.lastSeq;
            }
            fsTriggered = false;
            return;
          }
        } catch {
          if (ac.signal.aborted) {
            fsTriggered = false;
            return;
          }
          // Hub unreachable or restarting; fall back to passive abortable sleep woken by fs.watch.
        }
      }
      await sleepFn(Math.min(15_000, maxWaitMs), ac.signal);
      fsTriggered = false;
    } finally {
      if (wakeAc === ac) wakeAc = undefined;
    }
  };

  const coalesceBatch = async (
    initial: ListReportsResult,
    initialQuietMs: number,
  ): Promise<ListReportsResult> => {
    if (initialQuietMs <= 0) return readOpen();
    const coalesceStart = nowMs();
    let latest = initial;
    let sig = openReportSignature(latest);
    let quietRemainingMs = initialQuietMs;

    while (quietRemainingMs > 0) {
      const capRemainingMs = coalesceStart + maxCoalesceMs - nowMs();
      const deadlineRemainingMs = deadline - nowMs();
      const waitMs = Math.min(quietRemainingMs, capRemainingMs, deadlineRemainingMs);
      if (waitMs <= 0) break;

      const beforeWait = nowMs();
      await waitNextSignal(waitMs);
      latest = readOpen();
      if (latest.count === 0) return latest;

      const nextSig = openReportSignature(latest);
      if (nextSig !== sig) {
        sig = nextSig;
        quietRemainingMs = debounceMs;
      } else {
        quietRemainingMs -= Math.max(1, nowMs() - beforeWait);
      }
    }
    return readOpen();
  };

  const emitFound = (res: ListReportsResult): number => {
    if (options.json) {
      stdout(JSON.stringify(res, null, 2));
    } else {
      const lines = [
        `OPEN_REPORTS ${res.count} (${res.path})`,
        ...res.reports.map(
          (r) =>
            `  ${r.id}  ${r.type.padEnd(24)} ${(r.component ?? "-").padEnd(16)} x${String(r.occurrences).padEnd(3)} ${r.title}`,
        ),
      ];
      stdout(lines.join("\n"));
    }
    return 0;
  };

  try {
    // Check backlog immediately after arming fs.watch so zero events are missed.
    let current = readOpen();
    if (current.count > 0) {
      const newestMs = newestReportTimestampMs(current);
      const ageMs = newestMs > 0 ? Math.max(0, nowMs() - newestMs) : debounceMs;
      const remainingQuietMs = ageMs < debounceMs ? debounceMs - ageMs : 0;
      const settled = await coalesceBatch(current, remainingQuietMs);
      if (settled.count > 0) {
        return emitFound(settled);
      }
    }

    while (true) {
      const remainingMs = deadline - nowMs();
      if (remainingMs <= 0) {
        if (options.json) {
          stdout(
            JSON.stringify({ matched: false, count: 0, topic: REPORT_SUBMITTED_TOPIC }, null, 2),
          );
        } else {
          stdout("TIMEOUT waiting for open feedback reports");
        }
        return 124;
      }
      await waitNextSignal(remainingMs);
      current = readOpen();
      if (current.count > 0) {
        const settled = await coalesceBatch(current, debounceMs);
        if (settled.count > 0) {
          return emitFound(settled);
        }
      }
    }
  } finally {
    watcher?.close();
    wakeAc?.abort();
  }
}

function takeFlag(args: string[], i: number, flag: string): { value: string; nextIndex: number } {
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return { value, nextIndex: i + 1 };
}

function parsePositiveInt(raw: string, flag: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flag} must be a positive integer, got "${raw}"`);
  }
  return n;
}

/** CLI dispatcher for `ops wait ...`, `ops github pr-wait`, `ops vercel deploy-wait`, `ops do deploy-wait`. */
export async function runWaitCommand(argv: string[], deps: WaitDeps = {}): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    (deps.stdout ?? console.log)(WAIT_USAGE);
    return 0;
  }

  let timeoutSec: number | undefined;
  let intervalSec: number | undefined;
  let debounceSec: number | undefined;
  let failFast = true;
  let json = false;
  let topic: string | undefined;
  let source: string | undefined;
  let payloadRaw: string | undefined;
  let afterSeq: number | undefined;
  let deploymentId: string | undefined;
  let runId: string | undefined;
  let settleSec: number | undefined;
  let passSettleSec: number | undefined;
  let minChecks: number | undefined;
  let repoFlag: string | undefined;
  let prFlag: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      (deps.stdout ?? console.log)(WAIT_USAGE);
      return 0;
    }
    if (arg === "--json") {
      json = true;
    } else if (arg === "--fail-fast") {
      failFast = true;
    } else if (arg === "--no-fail-fast") {
      failFast = false;
    } else if (arg === "--timeout") {
      const taken = takeFlag(rest, i, "--timeout");
      const parsed = Number(taken.value);
      if ((sub === "reports" || sub === "report") && Number.isInteger(parsed) && parsed === 0) {
        timeoutSec = 0;
      } else {
        timeoutSec = parsePositiveInt(taken.value, "--timeout");
      }
      i = taken.nextIndex;
    } else if (arg === "--debounce") {
      const taken = takeFlag(rest, i, "--debounce");
      const parsed = Number(taken.value);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 300) {
        throw new Error(`--debounce must be an integer 0..300, got "${taken.value}"`);
      }
      debounceSec = parsed;
      i = taken.nextIndex;
    } else if (arg === "--interval") {
      const taken = takeFlag(rest, i, "--interval");
      intervalSec = parsePositiveInt(taken.value, "--interval");
      i = taken.nextIndex;
    } else if (arg === "--topic") {
      const taken = takeFlag(rest, i, "--topic");
      topic = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--source") {
      const taken = takeFlag(rest, i, "--source");
      source = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--payload") {
      const taken = takeFlag(rest, i, "--payload");
      payloadRaw = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--after-seq") {
      const taken = takeFlag(rest, i, "--after-seq");
      const parsed = Number(taken.value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--after-seq must be a non-negative integer, got "${taken.value}"`);
      }
      afterSeq = parsed;
      i = taken.nextIndex;
    } else if (arg === "--deployment") {
      const taken = takeFlag(rest, i, "--deployment");
      deploymentId = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--run-id") {
      const taken = takeFlag(rest, i, "--run-id");
      if (!/^[0-9]+$/.test(taken.value)) {
        throw new Error(`--run-id must be a numeric workflow run id, got "${taken.value}"`);
      }
      runId = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--settle") {
      const taken = takeFlag(rest, i, "--settle");
      settleSec = parsePositiveInt(taken.value, "--settle");
      i = taken.nextIndex;
    } else if (arg === "--pass-settle") {
      const taken = takeFlag(rest, i, "--pass-settle");
      const parsed = Number(taken.value);
      if (!Number.isInteger(parsed) || parsed < 0) {
        throw new Error(`--pass-settle must be a non-negative integer, got "${taken.value}"`);
      }
      passSettleSec = parsed;
      i = taken.nextIndex;
    } else if (arg === "--min-checks") {
      const taken = takeFlag(rest, i, "--min-checks");
      minChecks = parsePositiveInt(taken.value, "--min-checks");
      i = taken.nextIndex;
    } else if (arg === "--repo" || arg === "-R") {
      const taken = takeFlag(rest, i, arg);
      repoFlag = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--pr") {
      const taken = takeFlag(rest, i, "--pr");
      prFlag = parsePositiveInt(taken.value, "--pr");
      i = taken.nextIndex;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option "${arg}".\n\n${WAIT_USAGE}`);
    } else {
      positional.push(arg);
    }
  }

  switch (sub) {
    case "pr":
    case "pr-wait": {
      const ref =
        positional[0] ?? (repoFlag && prFlag !== undefined ? `${repoFlag}#${prFlag}` : undefined);
      if (!ref) {
        throw new Error(
          `Missing <owner/repo>#<n> (or --repo <owner/repo> --pr <n>).\n\n${WAIT_USAGE}`,
        );
      }
      const { repo, number } = parsePrRef(ref);
      const { exitCode } = await waitForPrChecks(
        {
          repo,
          number,
          runId,
          settleSec,
          passSettleSec:
            passSettleSec ?? (runId || deps.fetchPrChecks ? 0 : DEFAULT_PASS_SETTLE_SEC),
          minChecks,
          timeoutSec,
          intervalSec,
          failFast,
          json,
        },
        deps,
      );
      return exitCode;
    }
    case "run": {
      const repo = repoFlag ?? positional[0];
      const targetRunId = repoFlag ? (positional[0] ?? runId) : (positional[1] ?? runId);
      if (!repo || !targetRunId) {
        throw new Error(`Missing <owner/repo> <run-id>.\n\n${WAIT_USAGE}`);
      }
      if (!/^[0-9]+$/.test(targetRunId)) {
        throw new Error(`Invalid workflow run id "${targetRunId}".`);
      }
      const { exitCode } = await waitForPrChecks(
        {
          repo,
          number: Number(targetRunId),
          runId: targetRunId,
          settleSec,
          timeoutSec,
          intervalSec,
          failFast,
          json,
        },
        deps,
      );
      return exitCode;
    }
    case "vercel": {
      const idOrUrl = positional[0];
      if (!idOrUrl) throw new Error(`Missing <deployment-id-or-url>.\n\n${WAIT_USAGE}`);
      return await waitForVercelDeployment({ idOrUrl, timeoutSec, intervalSec, json }, deps);
    }
    case "do":
    case "digitalocean": {
      const appId = positional[0];
      if (!appId) throw new Error(`Missing <app-id>.\n\n${WAIT_USAGE}`);
      return await waitForDoDeployment(
        { appId, deploymentId, timeoutSec, intervalSec, json },
        deps,
      );
    }
    case "reports":
    case "report": {
      return await waitForOpenReports({ debounceSec, timeoutSec, json }, deps);
    }
    case "event": {
      if (!topic) throw new Error(`--topic <pattern> is required.\n\n${WAIT_USAGE}`);
      return await waitForHubEvent({ topic, afterSeq, timeoutSec, json }, deps);
    }
    case "publish": {
      if (!topic) throw new Error(`--topic <topic> is required.\n\n${WAIT_USAGE}`);
      const payload = payloadRaw ? (JSON.parse(payloadRaw) as Record<string, unknown>) : {};
      const published = await publishHubEvent(topic, payload, source ?? "ops-wait", deps);
      if (!published) {
        throw new Error(
          "Failed to publish event to local read hub (run `ops serve --background` if it stopped after idle timeout).",
        );
      }
      (deps.stdout ?? console.log)(JSON.stringify(published, null, 2));
      return 0;
    }
    default:
      throw new Error(`Unknown wait target "${sub}".\n\n${WAIT_USAGE}`);
  }
}
