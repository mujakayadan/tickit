#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveBinary } from "../packages/core/cli.ts";
import { loadConfig } from "../packages/core/config.ts";
import { makeContext } from "../packages/core/mcp-server.ts";
import {
  clearBitwardenSession,
  resolveBitwardenSession,
  writeBitwardenSession,
} from "../plugins/ops-bitwarden/client.ts";
import control from "../plugins/ops-control/provider.ts";
import {
  type ListReportsFilter,
  listReports,
  MAX_REPORTS,
  REPORT_STATUSES,
  REPORT_TYPES,
  type ReportStatusFilter,
  type ReportType,
} from "../plugins/ops-control/reports.ts";
import { inhouseStatus, resolveInhouseToken } from "../plugins/ops-inhouse/client.ts";
import { formatDuration } from "../plugins/ops-inhouse/login.ts";
import { dispatchHandoff, meshStatus } from "../plugins/ops-mesh/store.ts";
import { msgraphStatus } from "../plugins/ops-msgraph/client.ts";
import { runBenchCommand, runRouterCommand } from "./bench.ts";
import { fsCmd } from "./fs.ts";
import { REPO_ROOT } from "./lib.ts";
import {
  ensureServer,
  hubListenerPid,
  serveCommandArgs,
  serveLogPath,
  stopServer,
} from "./serve-client.ts";
import { runWaitCommand, WAIT_USAGE } from "./wait.ts";
import { worktree } from "./worktree.ts";

const USAGE = `ops — manage the tickit plugin suite from the terminal

  ops status              suite checkout, host harness, shared read hub, plugins, review settings
  ops setup [options]     install the CLIs the enabled plugins need (ops setup --help)
  ops doctor [--dir <d> | --investigation control|github] [--json]
                          check runtime, litemcp, read hub, config, and sign-in per tier
  ops serve [--background|--stop|--restart]
                          the shared read-tier MCP hub via litemcp serve (foreground by default)
  ops bench [--provider <id>] [--fallback-provider <id>] [--skill-mode <mode>] [--live-hub] [--json]
                          benchmark static tickit context vs litemcp routed meta-hub on this checkout
  ops router stats|config [options]
                          inspect live MoE router telemetry (~/.ops/router-metrics.jsonl) or print /mcp/_router client config
  ops worktree add|list|remove|clean …
                          linked checkouts for concurrent agents (ops worktree --help)
  ops fs status|refresh [options]
                          maintain the local SQLite + FTS5 filesystem index (ops fs --help)
  ops bitwarden unlock|lock|status [--json]
                          unlock/lock Bitwarden into ~/.ops/bitwarden.session (0600, live with no restart)
  ops inhouse login [options]
                          sign in to Inhouse and store token in ~/.ops/inhouse.token (ops inhouse login --help)
  ops inhouse status [--json]
                          check Inhouse token readiness, source, host, and expiration metadata
  ops msgraph login [options]
                          sign in to Microsoft Graph via OAuth2 PKCE and store connections in ~/.ops/msgraph/connections.json
  ops msgraph status [--json]
                          check Microsoft Graph connections, active account, and token expiration metadata
  ops install [--to <harness>] [--out <dir>] [--no-user-env]
                          set up ~/.ops/, the ops command, read hub token, and compile harness bundles
  ops uninstall           remove the ops command and read hub token
  ops wait pr|vercel|do|event|publish …
                          event-driven waiters for CI checks, deployments, and hub events (ops wait --help)
  ops mesh dispatch|status [options]
                          dispatch queued handoffs via Antigravity ConversationService or check mesh status (ops mesh --help)
  ops github pr-wait <owner/repo>#<n> [options]
                          wait fail-fast for PR checks via the local hub (alias for ops wait pr)
  ops vercel deploy-wait <id-or-url> [options]
                          wait for a Vercel deployment to reach a terminal state
  ops do deploy-wait <app-id> [options]
                          wait for a DigitalOcean App Platform deployment to reach a terminal state
  ops reports [--status open|active|all|...] [--type ...] [--component ...] [--limit <n>] [--json]
                          list local suite feedback reports from ~/.ops/feedback/reports.json`;

const REPORTS_USAGE = `ops reports — inspect local suite feedback reports

  ops reports [--status open|active|triaged|in_progress|resolved|wontfix|upstream|all]
              [--type bug|feature_request|new_plugin|mcp_down|guardrail_false_positive|template_or_docs_gap]
              [--component <name>] [--limit <n>] [--json]`;

const BITWARDEN_USAGE = `ops bitwarden — manage live ops-bitwarden vault sessions

  ops bitwarden unlock          run \`bw unlock --raw\` in your terminal and save to ~/.ops/bitwarden.session (0600, takes effect immediately with no restart)
  ops bitwarden lock            run \`bw lock\` and remove ~/.ops/bitwarden.session
  ops bitwarden status [--json] show active Bitwarden session source and readiness`;

const INHOUSE_USAGE = `ops inhouse — manage ops-inhouse authentication

  ops bitwarden unlock|lock|status [--json]
                          unlock/lock Bitwarden into ~/.ops/bitwarden.session (0600, live with no restart)
  ops inhouse login [options]   capture accessToken2 into ~/.ops/inhouse.token (ops inhouse login --help)
  ops inhouse status [--json]   show live Inhouse token readiness, source, host, and expiration metadata`;

const MSGRAPH_USAGE = `ops msgraph — manage ops-msgraph authentication

  ops msgraph login [options]   sign in via pure-Node OAuth2 PKCE or device code into ~/.ops/msgraph/connections.json
  ops msgraph status [--json]   show active Microsoft Graph connection, account, app id, and token expiration metadata`;

const MESH_USAGE = `ops mesh — dispatch and inspect cross-agent handoffs

  ops mesh dispatch <id> [--target <hint>] [--project-id <id>] [--model <alias>] [--force] [--json]
                          dispatch a queued handoff natively via Antigravity ConversationService (no-op on other harnesses)
  ops mesh status [--json]
                          show local ops-mesh readiness, native Antigravity bridge availability, and handoff counts`;

const SCRIPTS = {
  setup: "setup.ts",
  doctor: "doctor.ts",
  install: "install.ts",
  uninstall: "install.ts",
} as const;

type Command =
  | keyof typeof SCRIPTS
  | "status"
  | "serve"
  | "bench"
  | "router"
  | "worktree"
  | "bitwarden"
  | "inhouse"
  | "msgraph"
  | "fs"
  | "wait"
  | "mesh"
  | "github"
  | "vercel"
  | "do"
  | "reports";
const COMMANDS: readonly string[] = [
  ...Object.keys(SCRIPTS),
  "status",
  "serve",
  "bench",
  "router",
  "worktree",
  "bitwarden",
  "inhouse",
  "msgraph",
  "fs",
  "wait",
  "mesh",
  "github",
  "vercel",
  "do",
  "reports",
];

function script(file: string, args: string[]): number {
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", file), ...args], {
    stdio: "inherit",
  });
  return result.status ?? 1;
}

interface Status {
  suite: { root: string; branch: string | null; head: string | null };
  harness: { active: string | null; compiled: { target: string; dir: string }[] };
  readServer: {
    url: string;
    running: boolean;
    pid?: number;
    servers?: string[];
    fix?: string;
  };
  plugins: { name: string; version: string; enabled: boolean; privileged?: boolean }[];
  review: { enabled: boolean; lenses: Record<string, boolean> };
}

async function status(): Promise<number> {
  await ensureServer();
  const tool = control.tools.find((t) => t.name === "control_status");
  if (!tool) return 1;
  const s = (await tool.run({}, makeContext(control, tool, loadConfig()))) as Status;
  const server = s.readServer;
  console.log(`suite   ${s.suite.root} (${s.suite.branch ?? "detached"} @ ${s.suite.head ?? "?"})`);
  const compiled = s.harness.compiled.map((c) => `${c.target} (${c.dir})`).join(", ");
  console.log(
    `harness ${s.harness.active ?? "terminal"}${compiled ? `; compiled: ${compiled}` : ""}`,
  );
  const listener = server.running ? { listening: true } : await hubListenerPid(300);
  const serverDetail = server.running
    ? `${server.url} pid ${server.pid} (${server.servers?.length ?? 0} servers)`
    : listener.listening
      ? `occupied on ${server.url}${listener.pid ? ` (pid ${listener.pid})` : ""}; run \`ops serve --restart\``
      : `down. ${server.fix}`;
  console.log(`server  ${serverDetail}`);
  const lenses = Object.entries(s.review.lenses)
    .map(([id, on]) => `${id}${on ? "" : " (off)"}`)
    .join(", ");
  console.log(`review  ${s.review.enabled ? lenses : "off"}\n`);
  for (const p of s.plugins) {
    const flags = [p.enabled ? "" : "disabled", p.privileged ? "PRIVILEGED" : ""].filter(Boolean);
    console.log(`  ${p.name.padEnd(18)} ${p.version.padEnd(8)} ${flags.join(", ")}`);
  }
  return 0;
}

export function formatInhouseStatusReport(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): {
  json: Record<string, unknown>;
  lines: string[];
} {
  const st = inhouseStatus(env, nowMs);
  const res = resolveInhouseToken(env, nowMs);
  const json = {
    ...st,
    tokenPath: res.tokenPath,
    malformed: res.malformed,
    reason: res.reason,
  };

  const state = st.ready
    ? "ready"
    : res.malformed
      ? `malformed${res.reason ? ` (${res.reason})` : ""}`
      : st.expired
        ? "expired"
        : "not signed in";
  const sourceDesc =
    st.source === "file"
      ? `file (${res.tokenPath})`
      : st.source === "env"
        ? "env (INHOUSE_ACCESS_TOKEN)"
        : `none (checked INHOUSE_ACCESS_TOKEN and ${res.tokenPath})`;

  const lines = [`status  ${state}`, `source  ${sourceDesc}`];
  if (st.host) lines.push(`host    ${st.host}`);
  if (st.expiresAt) {
    const ttl =
      st.expiresInSeconds === null
        ? ""
        : st.expired
          ? ` (${formatDuration(st.expiresInSeconds)} ago)`
          : ` (in ${formatDuration(st.expiresInSeconds)})`;
    lines.push(`expires ${st.expiresAt}${ttl}`);
  }
  if (st.staleEnvIgnored) {
    lines.push(`env     ignored stale INHOUSE_ACCESS_TOKEN in favor of ${res.tokenPath}`);
  }
  if (!st.ready) {
    lines.push("fix     run `ops inhouse login`");
  }
  return { json, lines };
}

function runPluginLogin(pluginDir: string, args: string[]): number {
  const result = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "plugins", pluginDir, "login.ts"), ...args],
    { stdio: "inherit" },
  );
  return result.status ?? 1;
}

function runStatusSubcommand(
  rest: string[],
  usage: string,
  buildReport: () => { json: Record<string, unknown>; lines: string[] },
): number {
  let jsonFlag = false;
  for (const arg of rest) {
    if (arg === "--json") {
      jsonFlag = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(usage);
      return 0;
    } else {
      console.error(`Unknown option "${arg}"\n\n${usage}`);
      return 64;
    }
  }
  const report = buildReport();
  console.log(jsonFlag ? JSON.stringify(report.json, null, 2) : report.lines.join("\n"));
  return 0;
}

export function formatBitwardenStatusReport(env: NodeJS.ProcessEnv = process.env): {
  json: Record<string, unknown>;
  lines: string[];
} {
  const res = resolveBitwardenSession(env);
  const ready = res.session !== null;
  const sourceDesc =
    res.source === "file"
      ? `file (${res.sessionPath})`
      : res.source === "env"
        ? "env (BW_SESSION)"
        : `none (checked ${res.sessionPath} and BW_SESSION)`;
  const lines = [`status  ${ready ? "ready" : "locked"}`, `source  ${sourceDesc}`];
  if (!ready) lines.push("fix     run `ops bitwarden unlock`");
  return {
    json: {
      ready,
      source: res.source,
      sessionPath: res.sessionPath,
    },
    lines,
  };
}

function bitwardenCmd(args: string[]): number {
  const [sub, ...rest] = args;
  switch (sub) {
    case "unlock": {
      if (rest.includes("--help") || rest.includes("-h")) {
        console.log(BITWARDEN_USAGE);
        return 0;
      }
      let bin: ReturnType<typeof resolveBinary>;
      try {
        bin = resolveBinary("bw");
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
      }
      const result = spawnSync(bin.command, [...bin.prefixArgs, "unlock", "--raw"], {
        stdio: ["inherit", "pipe", "inherit"],
        encoding: "utf8",
      });
      if (result.status !== 0) {
        return result.status ?? 1;
      }
      const key = (result.stdout ?? "").trim();
      if (!key) {
        console.error("bw unlock --raw did not output a session key.");
        return 1;
      }
      const savedPath = writeBitwardenSession(key);
      console.log(
        `unlocked  saved session to ${savedPath} (mode 0600; takes effect immediately, no restart needed)`,
      );
      return 0;
    }
    case "lock": {
      try {
        const bin = resolveBinary("bw");
        spawnSync(bin.command, [...bin.prefixArgs, "lock"], { stdio: "inherit" });
      } catch {
        // Still clear the local session file even if bw is unavailable.
      }
      const removed = clearBitwardenSession();
      console.log(
        removed ? "locked    removed ~/.ops/bitwarden.session" : "locked    no session file found",
      );
      return 0;
    }
    case "status":
      return runStatusSubcommand(rest, BITWARDEN_USAGE, () => formatBitwardenStatusReport());
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(BITWARDEN_USAGE);
      return 0;
    default:
      console.error(`Unknown bitwarden subcommand "${sub}"\n\n${BITWARDEN_USAGE}`);
      return 64;
  }
}

function inhouseCmd(args: string[]): number {
  const [sub, ...rest] = args;
  switch (sub) {
    case "login":
      return runPluginLogin("ops-inhouse", rest);
    case "status":
      return runStatusSubcommand(rest, INHOUSE_USAGE, () => formatInhouseStatusReport());
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(INHOUSE_USAGE);
      return 0;
    default:
      console.error(`Unknown inhouse subcommand "${sub}"\n\n${INHOUSE_USAGE}`);
      return 64;
  }
}

export function formatMsgraphStatusReport(
  env: NodeJS.ProcessEnv = process.env,
  nowMs = Date.now(),
): {
  json: Record<string, unknown>;
  lines: string[];
} {
  const st = msgraphStatus(env, nowMs);
  const json: Record<string, unknown> = { ...st };
  const state = st.ready
    ? st.accessTokenExpired
      ? "ready (access token expired; refresh token stored)"
      : "ready"
    : st.connections.length > 0
      ? "needs login (missing refresh token or active selection)"
      : "not signed in";

  const lines = [`status  ${state}`, `store   ${st.storePath}`];
  if (st.activeConnection) {
    const accountLabel =
      st.connectedAs && st.connectedAs !== st.activeConnection
        ? `${st.activeConnection} (${st.connectedAs})`
        : st.activeConnection;
    lines.push(`account ${accountLabel}`);
  }
  if (st.appId) {
    lines.push(`appId   ${st.appId}${st.tenant ? ` (tenant ${st.tenant})` : ""}`);
  } else if (st.defaultAppId) {
    lines.push(`appId   ${st.defaultAppId} (saved default)`);
  }
  if (st.expiresAt) {
    const ttl =
      st.expiresInSeconds === null
        ? ""
        : st.accessTokenExpired
          ? ` (${formatDuration(st.expiresInSeconds)} ago)`
          : ` (in ${formatDuration(st.expiresInSeconds)})`;
    const refreshNote = st.hasRefreshToken ? "; refresh token stored" : "; no refresh token";
    lines.push(`expires ${st.expiresAt}${ttl}${refreshNote}`);
  }
  if (st.connections.length > 1) {
    lines.push(
      `saved   ${st.connections.map((c) => `${c.name}${c.active ? " *" : ""}`).join(", ")}`,
    );
  }
  if (!st.ready) {
    lines.push("fix     run `ops msgraph login`");
  }
  return { json, lines };
}

function msgraphCmd(args: string[]): number {
  const [sub, ...rest] = args;
  switch (sub) {
    case "login":
      return runPluginLogin("ops-msgraph", rest);
    case "status":
      return runStatusSubcommand(rest, MSGRAPH_USAGE, () => formatMsgraphStatusReport());
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(MSGRAPH_USAGE);
      return 0;
    default:
      console.error(`Unknown msgraph subcommand "${sub}"\n\n${MSGRAPH_USAGE}`);
      return 64;
  }
}

const VALID_REPORT_STATUS_FILTERS: readonly string[] = [...REPORT_STATUSES, "active", "all"];

export function formatReportsReport(filter: ListReportsFilter = {}): {
  json: ReturnType<typeof listReports>;
  lines: string[];
} {
  const res = listReports(filter);
  if (res.reports.length === 0) {
    return { json: res, lines: [`no matching reports (${res.path})`] };
  }
  const lines = res.reports.flatMap((r) => {
    const head = `${r.id}  ${r.status.padEnd(11)} ${r.type.padEnd(24)} ${(r.component ?? "-").padEnd(16)} x${String(r.occurrences).padEnd(3)} ${r.title}`;
    const meta = [
      r.disposition,
      r.githubIssueNumber ? `#${r.githubIssueNumber}` : undefined,
      r.prUrl,
    ]
      .filter(Boolean)
      .join(" | ");
    return meta ? [head, `          ${meta}`] : [head];
  });
  lines.push(`store   ${res.path} (${res.count}/${res.total})`);
  return { json: res, lines };
}

function reportsCmd(args: string[]): number {
  let jsonFlag = false;
  const filter: ListReportsFilter = {};
  const nextValue = (i: number, flag: string): string | null => {
    const val = args[i + 1];
    if (!val || val.startsWith("-")) {
      console.error(`${flag} requires a value\n\n${REPORTS_USAGE}`);
      return null;
    }
    return val;
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--json") {
      jsonFlag = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(REPORTS_USAGE);
      return 0;
    } else if (arg === "--status") {
      const val = nextValue(i, arg);
      if (!val) return 64;
      if (!VALID_REPORT_STATUS_FILTERS.includes(val)) {
        console.error(
          `Invalid --status "${val}". Expected one of: ${VALID_REPORT_STATUS_FILTERS.join(", ")}`,
        );
        return 64;
      }
      filter.status = val as ReportStatusFilter;
      i += 1;
    } else if (arg === "--type") {
      const val = nextValue(i, arg);
      if (!val) return 64;
      if (!(REPORT_TYPES as readonly string[]).includes(val)) {
        console.error(`Invalid --type "${val}". Expected one of: ${REPORT_TYPES.join(", ")}`);
        return 64;
      }
      filter.type = val as ReportType;
      i += 1;
    } else if (arg === "--component") {
      const val = nextValue(i, arg);
      if (!val) return 64;
      filter.component = val;
      i += 1;
    } else if (arg === "--limit") {
      const val = nextValue(i, arg);
      if (!val) return 64;
      const parsed = Number(val);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_REPORTS) {
        console.error(`Invalid --limit "${val}". Expected integer 1..${MAX_REPORTS}.`);
        return 64;
      }
      filter.limit = parsed;
      i += 1;
    } else {
      console.error(`Unknown option "${arg}"\n\n${REPORTS_USAGE}`);
      return 64;
    }
  }
  const report = formatReportsReport(filter);
  console.log(jsonFlag ? JSON.stringify(report.json, null, 2) : report.lines.join("\n"));
  return 0;
}

async function stopOrReport(): Promise<boolean> {
  const stopped = await stopServer();
  if (!stopped) console.error(`the read server did not stop; see ${serveLogPath()}`);
  return stopped;
}

async function serve(args: string[]): Promise<number> {
  const [mode] = args;
  switch (mode) {
    case undefined: {
      let bin: ReturnType<typeof resolveBinary>;
      try {
        bin = resolveBinary("litemcp");
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
      }
      const result = spawnSync(bin.command, [...bin.prefixArgs, ...serveCommandArgs()], {
        cwd: REPO_ROOT,
        stdio: "inherit",
      });
      return result.status ?? 1;
    }
    case "--stop":
      return (await stopOrReport()) ? 0 : 1;
    case "--restart":
    case "--background": {
      if (mode === "--restart" && !(await stopOrReport())) return 1;
      const health = await ensureServer();
      console.log(
        health
          ? `read hub pid ${health.pid} (${health.servers.length} servers)`
          : `did not start; see ${serveLogPath()}`,
      );
      return health ? 0 : 1;
    }
    default:
      console.error(USAGE);
      return 64;
  }
}

const HANDOFF_ID_RE = /^HND-[0-9]{4,8}$/;

async function meshCmd(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  switch (sub) {
    case "status": {
      let jsonFlag = false;
      for (const arg of rest) {
        if (arg === "--json") jsonFlag = true;
        else if (arg === "--help" || arg === "-h") {
          console.log(MESH_USAGE);
          return 0;
        } else {
          console.error(`Unknown option "${arg}"\n\n${MESH_USAGE}`);
          return 64;
        }
      }
      const st = meshStatus();
      if (jsonFlag) {
        console.log(JSON.stringify(st, null, 2));
      } else {
        const counts = st.counts as Record<string, number>;
        console.log(
          `bridge  ${st.antigravityNativeDispatch ? "antigravity native" : "queue only (no ConversationService env)"}`,
        );
        console.log(`hub     ${String(st.hubOrigin)}`);
        console.log(
          `counts  pending=${counts.pending ?? 0} claimed=${counts.claimed ?? 0} replied=${counts.replied ?? 0} cancelled=${counts.cancelled ?? 0}`,
        );
      }
      return 0;
    }
    case "dispatch": {
      let id: string | undefined;
      let targetHint: string | undefined;
      let projectId: string | undefined;
      let model: string | undefined;
      let force = false;
      let jsonFlag = false;
      const nextValue = (i: number, flag: string): string | null => {
        const val = rest[i + 1];
        if (!val || val.startsWith("-")) {
          console.error(`${flag} requires a value\n\n${MESH_USAGE}`);
          return null;
        }
        return val;
      };
      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i] ?? "";
        if (arg === "--help" || arg === "-h") {
          console.log(MESH_USAGE);
          return 0;
        }
        if (arg === "--json") {
          jsonFlag = true;
        } else if (arg === "--force") {
          force = true;
        } else if (arg === "--target") {
          const val = nextValue(i, arg);
          if (!val) return 64;
          targetHint = val;
          i += 1;
        } else if (arg === "--project-id") {
          const val = nextValue(i, arg);
          if (!val) return 64;
          projectId = val;
          i += 1;
        } else if (arg === "--model") {
          const val = nextValue(i, arg);
          if (!val) return 64;
          model = val;
          i += 1;
        } else if (!arg.startsWith("-") && !id) {
          id = arg;
        } else {
          console.error(`Unknown argument "${arg}"\n\n${MESH_USAGE}`);
          return 64;
        }
      }
      if (!id || !HANDOFF_ID_RE.test(id)) {
        console.error(`Valid handoff id (HND-0001) required\n\n${MESH_USAGE}`);
        return 64;
      }
      try {
        const res = await dispatchHandoff(id, { targetHint, projectId, model, force });
        if (jsonFlag) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.dispatched) {
          const proj = res.handoff.targetProjectId
            ? ` (project ${res.handoff.targetProjectId})`
            : "";
          console.log(
            `dispatched ${res.handoff.id} -> conversation ${res.handoff.spawnedConversationId}${proj}`,
          );
        } else {
          console.log(res.note ?? `${res.handoff.id} kept in queue`);
        }
        return 0;
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
      }
    }
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(MESH_USAGE);
      return 0;
    default:
      console.error(`Unknown mesh subcommand "${sub}"\n\n${MESH_USAGE}`);
      return 64;
  }
}

async function main(command: Command, args: string[]): Promise<number> {
  switch (command) {
    case "status":
      return status();
    case "serve":
      return serve(args);
    case "bench":
      return runBenchCommand(args);
    case "router":
      return runRouterCommand(args);
    case "worktree":
      return worktree(args);
    case "bitwarden":
      return bitwardenCmd(args);
    case "inhouse":
      return inhouseCmd(args);
    case "msgraph":
      return msgraphCmd(args);
    case "fs":
      return fsCmd(args);
    case "wait":
      return runWaitCommand(args);
    case "mesh":
      return meshCmd(args);
    case "github": {
      const [sub, ...rest] = args;
      if (sub === "pr-wait") return runWaitCommand(["pr", ...rest]);
      console.error(WAIT_USAGE);
      return sub === "-h" || sub === "--help" || sub === undefined ? 0 : 64;
    }
    case "vercel": {
      const [sub, ...rest] = args;
      if (sub === "deploy-wait") return runWaitCommand(["vercel", ...rest]);
      console.error(WAIT_USAGE);
      return sub === "-h" || sub === "--help" || sub === undefined ? 0 : 64;
    }
    case "do": {
      const [sub, ...rest] = args;
      if (sub === "deploy-wait") return runWaitCommand(["do", ...rest]);
      console.error(WAIT_USAGE);
      return sub === "-h" || sub === "--help" || sub === undefined ? 0 : 64;
    }
    case "reports":
      return reportsCmd(args);
    case "uninstall":
      return script(SCRIPTS.uninstall, ["--uninstall", ...args]);
    case "setup":
    case "doctor":
    case "install":
      return script(SCRIPTS[command], args);
    default: {
      const unhandled: never = command;
      return unhandled;
    }
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== undefined && COMMANDS.includes(command)) {
    process.exitCode = await main(command as Command, rest);
  } else {
    console.log(USAGE);
    process.exitCode = command === undefined || command === "help" || command === "--help" ? 0 : 64;
  }
}
