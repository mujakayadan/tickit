#!/usr/bin/env node
/**
 * Pure-Node OAuth 2.0 desktop loopback PKCE login for YouTube Data API v3.
 * Requests least-privilege YouTube-only scopes (never cloud-platform) and stores
 * credentials in ~/.ops/google/youtube/credentials.json (mode 0600).
 */
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { platform } from "node:os";
import { pathToFileURL } from "node:url";
import {
  type DesktopOAuthClient,
  type FetchLike,
  loginYouTubeDesktop,
  readDesktopClientFile,
  resolveStoredYouTubeClient,
  validateYouTubeScopes,
  writeYouTubeClient,
  YOUTUBE_DEFAULT_SCOPE,
  YOUTUBE_READONLY_SCOPE,
} from "./youtube-auth.ts";

const DEFAULT_TIMEOUT_SEC = 300;

export const USAGE = `Usage: ops google youtube-login [options]

Signs in to YouTube using a pure-Node OAuth 2.0 desktop loopback PKCE flow with
least-privilege YouTube-only scopes (no gcloud CLI and no cloud-platform scope)
and stores tokens in ~/.ops/google/youtube/credentials.json (mode 0600).

Pass --client-file <path-to-client_secret_*.json> once to cache the Desktop OAuth
client in ~/.ops/google/youtube/client.json (mode 0600). Future runs reuse that
saved client (or gogcli's credentials.json when it includes client_secret).

Options:
  --client-file <path>   Path to Google Cloud Desktop app OAuth client JSON (saved once to ~/.ops/google/youtube/client.json).
  --readonly             Request youtube.readonly scope instead of youtube.force-ssl.
  --scopes <csv>         Comma-separated YouTube scopes (allowlisted YouTube scopes only).
  --timeoutSec <n>       Timeout in seconds (default ${DEFAULT_TIMEOUT_SEC}).
  --no-open              Print OPS_GOOGLE_YOUTUBE_AUTH_URL without opening the browser.
  -h, --help             Show this help.

Stdout: OPS_GOOGLE_YOUTUBE_AUTH_URL=<authorize-url>
Never paste authorization URLs, codes, client_secret JSON, or tokens into chat.`;

export interface YouTubeLoginOptions {
  clientFile?: string;
  scopes: string[];
  timeoutMs: number;
  openBrowser: boolean;
  help: boolean;
}

export class CliUsageError extends Error {}

export function parseYouTubeLoginArgs(argv: string[]): YouTubeLoginOptions {
  let clientFile: string | undefined;
  let readonly = false;
  let explicitScopes: string[] | undefined;
  let timeoutSec = DEFAULT_TIMEOUT_SEC;
  let openBrowser = true;
  let help = false;

  const takeValue = (flag: string, inline: string | undefined, idx: number): [string, number] => {
    const val = inline ?? argv[idx + 1];
    if (!val || (!inline && val.startsWith("-"))) {
      throw new CliUsageError(`${flag} requires a value.`);
    }
    return [val, inline !== undefined ? idx : idx + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    const eqIdx = arg.indexOf("=");
    const flag = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
    const inline = eqIdx > 0 ? arg.slice(eqIdx + 1) : undefined;

    switch (flag) {
      case "-h":
      case "--help":
        help = true;
        break;
      case "--no-open":
        openBrowser = false;
        break;
      case "--readonly":
        readonly = true;
        break;
      case "--client-file": {
        const [val, nextIdx] = takeValue(flag, inline, i);
        clientFile = val.trim();
        i = nextIdx;
        break;
      }
      case "--scopes": {
        const [val, nextIdx] = takeValue(flag, inline, i);
        explicitScopes = val
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i = nextIdx;
        break;
      }
      case "--timeoutSec": {
        const [val, nextIdx] = takeValue(flag, inline, i);
        const parsed = Number(val);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new CliUsageError(`--timeoutSec must be a positive number (got "${val}").`);
        }
        timeoutSec = parsed;
        i = nextIdx;
        break;
      }
      default:
        throw new CliUsageError(`Unknown option "${arg}".`);
    }
  }

  if (readonly && explicitScopes) {
    throw new CliUsageError("Cannot combine --readonly with --scopes.");
  }

  const rawScopes = explicitScopes ?? [readonly ? YOUTUBE_READONLY_SCOPE : YOUTUBE_DEFAULT_SCOPE];
  const scopes = help ? rawScopes : validateYouTubeScopes(rawScopes);

  return {
    ...(clientFile ? { clientFile } : {}),
    scopes,
    timeoutMs: Math.round(timeoutSec * 1000),
    openBrowser,
    help,
  };
}

function defaultOpenBrowser(url: string): void {
  const os = platform();
  const child =
    os === "win32"
      ? spawn("rundll32", ["url.dll,FileProtocolHandler", url], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        })
      : spawn(os === "darwin" ? "open" : "xdg-open", [url], {
          detached: true,
          stdio: "ignore",
        });
  child.on("error", () => {});
  child.unref();
}

export interface YouTubeLoginDeps {
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  fetchImpl?: FetchLike;
  openBrowser?: (url: string) => void;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function runYouTubeLogin(
  argv: string[],
  deps: YouTubeLoginDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));

  let opts: YouTubeLoginOptions;
  try {
    opts = parseYouTubeLoginArgs(argv);
  } catch (err) {
    stderr(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 64;
  }

  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  let client: DesktopOAuthClient;
  let shouldPersistClient = false;

  if (opts.clientFile) {
    try {
      client = readDesktopClientFile(opts.clientFile);
    } catch (err) {
      stderr(err instanceof Error ? err.message : String(err));
      return 1;
    }
    if (!client.clientSecret) {
      stderr(
        `Google Desktop OAuth client JSON (${opts.clientFile}) is missing client_secret. Google's token endpoint requires client_secret for Desktop app clients — pass the downloaded client_secret_*.json from Google Cloud Console (not a keyring-only gogcli credentials.json).`,
      );
      return 2;
    }
    shouldPersistClient = true;
  } else {
    const resolved = resolveStoredYouTubeClient(env);
    if (!resolved.client) {
      if (resolved.gogKeyringOnlyPath) {
        stderr(
          `Found gogcli's credentials.json (${resolved.gogKeyringOnlyPath}), but gogcli stores client_secret in the OS keyring rather than in that file, and Google's token endpoint requires client_secret for Desktop OAuth clients. Run \`ops google youtube-login --client-file <path-to-client_secret_*.json>\` once (it will be saved to ~/.ops/google/youtube/client.json at mode 0600 for future runs).`,
        );
      } else {
        stderr(
          "Missing Desktop OAuth client JSON. Run `ops google youtube-login --client-file <path-to-client_secret_*.json>` once (it will be saved to ~/.ops/google/youtube/client.json at mode 0600 for future runs; see google-setup).",
        );
      }
      return 2;
    }
    client = resolved.client;
    const label =
      resolved.source === "ops_client"
        ? "saved YouTube OAuth client"
        : resolved.source === "ops_credentials"
          ? "existing YouTube credentials"
          : "gogcli";
    stderr(`Reusing Desktop OAuth client from ${label} (${resolved.path}).`);
  }

  const openBrowser = deps.openBrowser ?? defaultOpenBrowser;
  const shouldOpen = opts.openBrowser && env.OPS_GOOGLE_NO_OPEN !== "1";

  try {
    const summary = await loginYouTubeDesktop({
      client,
      scopes: opts.scopes,
      timeoutMs: opts.timeoutMs,
      env,
      ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
      ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      onAuthorizeUrl: (authUrl) => {
        stdout(`OPS_GOOGLE_YOUTUBE_AUTH_URL=${authUrl}`);
        stderr(
          "Open OPS_GOOGLE_YOUTUBE_AUTH_URL in your browser and choose the intended YouTube channel identity. Do not paste the URL into chat. Waiting for loopback callback…",
        );
        if (shouldOpen) openBrowser(authUrl);
      },
    });
    if (shouldPersistClient) {
      const cachedPath = writeYouTubeClient(client, env);
      stderr(`Saved Desktop OAuth client to ${cachedPath} (mode 0600) for future runs.`);
    }
    stderr(
      `YouTube OAuth authorized (scopes: ${summary.scopes.join(", ")}). Stored in ${summary.storePath} (mode 0600).`,
    );
    return 0;
  } catch (err) {
    stderr(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(realpathSync(entry)).href) {
  runYouTubeLogin(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: Error) => {
      console.error(err.message);
      process.exitCode = 1;
    });
}
