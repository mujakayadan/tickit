import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { platform, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, it } from "vitest";
import { deepMerge, loadConfig } from "../plugins/ops-google/lib/core/config.ts";
import { callTool } from "../plugins/ops-google/lib/core/mcp-server.ts";
import { ToolError } from "../plugins/ops-google/lib/core/schema-helpers.ts";
import google from "../plugins/ops-google/provider.ts";
import {
  checkYouTubeUploadPath,
  clientFor,
  extractChannelIdFromHandleHtml,
  formatYouTubeApiError,
  lookupPublicYouTubeChannel,
  parseAtomFeed,
  parseYouTubeApiError,
  youtubeChannelReadiness,
} from "../plugins/ops-google/youtube-api.ts";
import {
  buildYouTubeAuthorizeUrl,
  createPkceChallenge,
  defaultGogClientPath,
  ensureYouTubeAccessToken,
  type FetchLike,
  loginYouTubeDesktop,
  parseDesktopClientJson,
  readYouTubeCredentials,
  refreshYouTubeCredentials,
  startLoopbackCallbackServer,
  TOKEN_EXPIRY_BUFFER_MS,
  validateYouTubeScopes,
  writeYouTubeCredentials,
  YOUTUBE_DEFAULT_SCOPE,
  YOUTUBE_READONLY_SCOPE,
  youtubeClientPath,
  youtubeCredentialsPath,
} from "../plugins/ops-google/youtube-auth.ts";
import {
  CliUsageError,
  parseYouTubeLoginArgs,
  runYouTubeLogin,
} from "../plugins/ops-google/youtube-login.ts";
import { formatGoogleStatusReport } from "../scripts/ops.ts";

const channelId = `UC${"a".repeat(22)}`;
const videoId = "abcdefghijk";
const details = {
  title: "Demo",
  description: "Overview",
  language: "en",
  madeForKids: false,
  syntheticMedia: true,
};
const dirs: string[] = [];
async function asset(name: string, data: string | Buffer) {
  const dir = await mkdtemp(join(tmpdir(), "media-test-"));
  dirs.push(dir);
  const file = join(dir, name);
  await writeFile(file, data);
  return file;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const channel = () => Response.json({ items: [{ id: channelId, snippet: { title: "Demo" } }] });
const video = (status = {}) =>
  Response.json({
    items: [
      {
        id: videoId,
        snippet: { channelId },
        status: {
          privacyStatus: "private",
          uploadStatus: "processed",
          embeddable: true,
          ...status,
        },
      },
    ],
  });
const tracks = (state = "serving", draft = false) =>
  Response.json({
    items: [
      {
        id: "manual",
        snippet: { language: "en", status: state, isDraft: draft, trackKind: "standard" },
      },
    ],
  });
function mock(...responses: Response[]) {
  const calls: { url: string; options: RequestInit }[] = [];
  const client = clientFor("fixture", async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return responses.shift() ?? new Response(null, { status: 500 });
  });
  return { client, calls };
}
function session(path: string) {
  return new Response(null, {
    headers: { location: `https://www.googleapis.com/upload/youtube/v3/${path}?upload_id=test` },
  });
}
it("stages private uploads in chunks without notifying subscribers", async () => {
  const data = Buffer.alloc(8 * 1024 * 1024 + 3);
  data.write("ftyp", 4);
  const file = await asset("clip.mp4", data);
  const { client, calls } = mock(
    channel(),
    session("videos"),
    new Response(null, { status: 308, headers: { Range: "bytes=0-8388607" } }),
    Response.json({ id: videoId, snippet: { channelId }, status: { privacyStatus: "private" } }),
  );
  await client.stage(channelId, file, details);
  assert.match(calls[1]?.url ?? "", /notifySubscribers=false/);
  assert.deepEqual(JSON.parse(String(calls[1]?.options.body)).status, {
    privacyStatus: "private",
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: true,
  });
  assert.equal(
    new Headers(calls[3]?.options.headers).get("content-range"),
    "bytes 8388608-8388610/8388611",
  );
});
it("rejects a wrong channel and untrusted upload destination", async () => {
  const data = await asset("clip.mp4", "0000ftypdemo");
  await assert.rejects(mock(channel()).client.stage("other", data, details), /matching/);
  const { calls, client } = mock(
    channel(),
    new Response(null, {
      headers: { location: "https://example.com/upload/youtube/v3/videos?upload_id=test" },
    }),
  );
  await assert.rejects(client.stage(channelId, data, details), /session/);
  assert.equal(calls.length, 2);
});
it("adds a separate timed Turkish track and refuses duplicates", async () => {
  const file = await asset("clip.tr.srt", "1\n00:00:00,000 --> 00:00:02,000\nGörüşürüz\n");
  const { client, calls } = mock(
    channel(),
    video(),
    tracks(),
    session("captions"),
    Response.json({ id: "caption", snippet: { status: "syncing" } }),
  );
  await client.caption(channelId, videoId, "tr", file);
  assert.deepEqual(JSON.parse(String(calls[3]?.options.body)).snippet, {
    videoId,
    language: "tr",
    name: "tr",
    isDraft: false,
  });
  await assert.rejects(
    mock(channel(), video(), tracks()).client.caption(channelId, videoId, "en", file),
    /already exists/,
  );
});
it("does not release without matching approval, processing and selected captions", async () => {
  await assert.rejects(
    callTool(
      google,
      google.tools,
      "google_youtube_publish",
      {
        channelId,
        videoId,
        languages: ["en", "tr"],
        visibility: "public",
        confirm: "wrong",
      },
      deepMerge(loadConfig(), { providers: { google: { allowPrivileged: true } } }),
    ),
    /Confirmation mismatch/,
  );
  for (const [v, c, lang] of [
    [video(), tracks(), "tr"],
    [video(), tracks("syncing"), "en"],
    [video(), tracks("serving", true), "en"],
    [video({ uploadStatus: "uploaded" }), tracks(), "en"],
    [video({ publishAt: "scheduled" }), tracks(), "en"],
  ] as const) {
    const { client, calls } = mock(channel(), v, c);
    await assert.rejects(client.release(channelId, videoId, "public", [lang]), /requires|Missing/);
    assert.equal(calls.length, 3);
  }
});
it("releases and updates visibility between private, unlisted, and public while preserving status fields", async () => {
  const { client, calls } = mock(
    channel(),
    video(),
    tracks(),
    Response.json({ id: videoId, status: { privacyStatus: "unlisted" } }),
  );
  await client.release(channelId, videoId, "unlisted", ["en"]);
  assert.deepEqual(JSON.parse(String(calls[3]?.options.body)), {
    id: videoId,
    status: { privacyStatus: "unlisted", embeddable: true },
  });

  // Unlisted -> public promotion works while preserving status fields
  const promo = mock(
    channel(),
    video({ privacyStatus: "unlisted" }),
    tracks(),
    Response.json({ id: videoId, status: { privacyStatus: "public" } }),
  );
  await promo.client.release(channelId, videoId, "public", ["en"]);
  assert.deepEqual(JSON.parse(String(promo.calls[3]?.options.body)), {
    id: videoId,
    status: { privacyStatus: "public", embeddable: true },
  });

  // Public -> private revert works without requiring captions
  const revert = mock(
    channel(),
    video({ privacyStatus: "public" }),
    tracks("syncing"),
    Response.json({ id: videoId, status: { privacyStatus: "private" } }),
  );
  await revert.client.release(channelId, videoId, "private", []);
  assert.deepEqual(JSON.parse(String(revert.calls[3]?.options.body)), {
    id: videoId,
    status: { privacyStatus: "private", embeddable: true },
  });
});

function rawHttpGet(port: number, path: string, hostHeader: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers: { Host: hostHeader } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function tokenJsonResponse(
  body: unknown,
  status = 200,
): { ok: boolean; status: number; statusText: string; text(): Promise<string> } {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  };
}

describe("YouTube HTTP 403 / 4xx structured error parsing (RPT-0032)", () => {
  const cases: {
    label: string;
    body: unknown;
    expectedReason: string;
    remediationMatch: RegExp;
  }[] = [
    {
      label: "accessNotConfigured",
      body: {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "YouTube Data API v3 has not been used in project 123 or it is disabled.",
          errors: [{ domain: "usageLimits", reason: "accessNotConfigured" }],
        },
      },
      expectedReason: "accessNotConfigured",
      remediationMatch: /Enable YouTube Data API v3/i,
    },
    {
      label: "SERVICE_DISABLED in details",
      body: {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "API disabled",
          details: [{ reason: "SERVICE_DISABLED" }],
        },
      },
      expectedReason: "accessNotConfigured",
      remediationMatch: /Enable YouTube Data API v3/i,
    },
    {
      label: "insufficientPermissions",
      body: {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "Request had insufficient authentication scopes.",
          errors: [{ domain: "global", reason: "insufficientPermissions" }],
        },
      },
      expectedReason: "insufficientPermissions",
      remediationMatch: /youtube\.force-ssl.*google-setup/i,
    },
    {
      label: "quotaExceeded",
      body: {
        error: {
          code: 403,
          status: "RESOURCE_EXHAUSTED",
          message: "The request cannot be completed because you have exceeded your quota.",
          errors: [{ domain: "youtube.quota", reason: "quotaExceeded" }],
        },
      },
      expectedReason: "quotaExceeded",
      remediationMatch: /daily quota/i,
    },
    {
      label: "dailyLimitExceeded",
      body: {
        error: {
          code: 403,
          message: "Daily Limit Exceeded",
          errors: [{ domain: "usageLimits", reason: "dailyLimitExceeded" }],
        },
      },
      expectedReason: "dailyLimitExceeded",
      remediationMatch: /daily limit/i,
    },
    {
      label: "youtubeSignupRequired",
      body: {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "Unauthorized",
          errors: [{ domain: "youtube.header", reason: "youtubeSignupRequired" }],
        },
      },
      expectedReason: "youtubeSignupRequired",
      remediationMatch: /active YouTube channel/i,
    },
    {
      label: "forbidden",
      body: {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "Forbidden",
          errors: [{ domain: "youtube.channel", reason: "forbidden" }],
        },
      },
      expectedReason: "forbidden",
      remediationMatch: /channel owner or manager/i,
    },
    {
      label: "accountSuspended",
      body: {
        error: {
          code: 403,
          errors: [{ reason: "accountSuspended" }],
        },
      },
      expectedReason: "accountSuspended",
      remediationMatch: /suspended or closed/i,
    },
  ];

  for (const tc of cases) {
    it(`surfaces allowlisted 403 reason "${tc.label}" in google_youtube_channel`, async () => {
      const { client } = mock(Response.json(tc.body, { status: 403 }));
      await assert.rejects(
        () => client.channel(),
        (err: unknown) =>
          err instanceof ToolError &&
          err.message.includes(`HTTP 403 (${tc.expectedReason}`) &&
          tc.remediationMatch.test(err.message),
      );
    });
  }

  it("falls back safely on unknown, malformed, HTML, or empty 403 bodies without leaking tokens or raw text", async () => {
    const secretToken = "ya29.a0AfB_super_secret_bearer_token_never_echo";
    const unknownJson = JSON.stringify({
      error: {
        code: 403,
        message: `Raw secret ${secretToken} and untrusted prose`,
        errors: [{ reason: "unlistedCustomReason" }],
      },
    });
    const parsedUnknown = parseYouTubeApiError(403, unknownJson);
    assert.equal(parsedUnknown.reason, "unknown");
    assert.match(parsedUnknown.message, /HTTP 403 \(unknown\)/);
    assert.equal(parsedUnknown.message.includes(secretToken), false);
    assert.equal(parsedUnknown.message.includes("unlistedCustomReason"), false);
    assert.equal(parsedUnknown.message.includes("untrusted prose"), false);

    const htmlBody = `<html><body>403 Forbidden Authorization: Bearer ${secretToken}</body></html>`;
    const { client: htmlClient } = mock(
      new Response(htmlBody, {
        status: 403,
        headers: { "Content-Type": "text/html", "X-Debug-Token": secretToken },
      }),
    );
    await assert.rejects(
      () => htmlClient.channel(),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("HTTP 403 (unknown)") &&
        !err.message.includes(secretToken) &&
        !err.message.includes("<html>"),
    );

    const { client: emptyClient } = mock(new Response(null, { status: 403 }));
    await assert.rejects(
      () => emptyClient.channel(),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("HTTP 403 (unknown)") &&
        err.message.includes("google-setup"),
    );

    // HTTP 401 maps to authError
    assert.match(formatYouTubeApiError(401, ""), /HTTP 401 \(authError\)/);
  });

  it("retries once with forceRefresh on HTTP 401 when using a token provider function", async () => {
    let refreshes = 0;
    const seenAuth: string[] = [];
    const client = clientFor(
      async (forceRefresh) => {
        if (forceRefresh) {
          refreshes += 1;
          return "ya29.refreshed-token";
        }
        return "ya29.expired-token";
      },
      async (_url, init) => {
        const auth = new Headers(init?.headers).get("Authorization") ?? "";
        seenAuth.push(auth);
        if (auth === "Bearer ya29.expired-token") {
          return Response.json(
            { error: { code: 401, status: "UNAUTHENTICATED", errors: [{ reason: "authError" }] } },
            { status: 401 },
          );
        }
        return channel();
      },
    );
    const res = await client.channel();
    assert.equal(res.channelId, channelId);
    assert.equal(refreshes, 1);
    assert.deepEqual(seenAuth, ["Bearer ya29.expired-token", "Bearer ya29.refreshed-token"]);
  });
});

describe("YouTube least-privilege desktop OAuth loopback PKCE flow (RPT-0031)", () => {
  it("enforces YouTube-only least-privilege scopes and rejects cloud-platform", () => {
    assert.deepEqual(validateYouTubeScopes([]), [YOUTUBE_DEFAULT_SCOPE]);
    assert.deepEqual(validateYouTubeScopes([YOUTUBE_READONLY_SCOPE]), [YOUTUBE_READONLY_SCOPE]);
    assert.throws(
      () => validateYouTubeScopes(["https://www.googleapis.com/auth/cloud-platform"]),
      (err: unknown) => err instanceof ToolError && /not allowed/i.test(err.message),
    );
    assert.throws(
      () =>
        validateYouTubeScopes([
          YOUTUBE_DEFAULT_SCOPE,
          "https://www.googleapis.com/auth/cloud-platform",
        ]),
      ToolError,
    );
  });

  it("parses Desktop app OAuth client JSON and rejects Web clients", () => {
    assert.deepEqual(
      parseDesktopClientJson(
        JSON.stringify({
          installed: {
            client_id: "123456.apps.googleusercontent.com",
            client_secret: "GOCSPX-test-secret",
          },
        }),
      ),
      { clientId: "123456.apps.googleusercontent.com", clientSecret: "GOCSPX-test-secret" },
    );
    assert.deepEqual(
      parseDesktopClientJson(
        JSON.stringify({ installed: { client_id: "123456.apps.googleusercontent.com" } }),
      ),
      { clientId: "123456.apps.googleusercontent.com" },
    );
    assert.deepEqual(
      parseDesktopClientJson(
        JSON.stringify({
          client_id: "789012.apps.googleusercontent.com",
          client_secret: "GOCSPX-gog-flat-secret",
        }),
      ),
      {
        clientId: "789012.apps.googleusercontent.com",
        clientSecret: "GOCSPX-gog-flat-secret",
      },
    );
    assert.throws(
      () => parseDesktopClientJson(JSON.stringify({ web: { client_id: "web-id" } })),
      /Desktop app OAuth client/,
    );
    assert.throws(() => parseDesktopClientJson("not-json"), /failed to parse JSON/);

    assert.equal(defaultGogClientPath({ OPS_HOME: "/tmp/x" }, "win32"), null);
    assert.equal(
      defaultGogClientPath({ GOG_HOME: "/custom/gog" }, "linux"),
      join("/custom/gog", "credentials.json"),
    );
    assert.equal(
      defaultGogClientPath({ APPDATA: "C:\\Users\\demo\\AppData\\Roaming" }, "win32"),
      join("C:\\Users\\demo\\AppData\\Roaming", "gogcli", "credentials.json"),
    );
    assert.equal(
      defaultGogClientPath({ HOME: "/Users/demo" }, "darwin"),
      join("/Users/demo", "Library", "Application Support", "gogcli", "credentials.json"),
    );
    assert.equal(
      defaultGogClientPath({ XDG_CONFIG_HOME: "/home/demo/.cfg" }, "linux"),
      join("/home/demo/.cfg", "gogcli", "credentials.json"),
    );
  });

  it("builds PKCE S256 authorize URL without cloud-platform scope", () => {
    const pkce = createPkceChallenge();
    assert.equal(pkce.codeChallengeMethod, "S256");
    assert.equal(
      createHash("sha256").update(pkce.codeVerifier).digest("base64url"),
      pkce.codeChallenge,
    );
    const url = new URL(
      buildYouTubeAuthorizeUrl({
        clientId: "123456.apps.googleusercontent.com",
        redirectUri: "http://127.0.0.1:43210",
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
      }),
    );
    assert.equal(`${url.origin}${url.pathname}`, "https://accounts.google.com/o/oauth2/v2/auth");
    assert.equal(url.searchParams.get("scope"), YOUTUBE_DEFAULT_SCOPE);
    assert.equal(url.searchParams.get("scope")?.includes("cloud-platform"), false);
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("include_granted_scopes"), "false");
  });

  it("enforces strict loopback callback checks (method, host, path, state, code, errors)", async () => {
    const server = await startLoopbackCallbackServer({
      expectedState: "yt-state-123",
      timeoutMs: 5000,
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      assert.equal((await fetch(base, { method: "POST" })).status, 405);
      assert.equal(
        await rawHttpGet(server.port, "/?code=x&state=yt-state-123", "evil.example"),
        403,
      );
      assert.equal((await fetch(`${base}/favicon.ico`)).status, 204);
      assert.equal((await fetch(`${base}/other`)).status, 404);
      assert.equal((await fetch(`${base}/?code=abc&state=wrong`)).status, 403);
      assert.equal((await fetch(`${base}/?state=yt-state-123`)).status, 400);
      assert.equal((await fetch(`${base}/?code=yt-auth-code&state=yt-state-123`)).status, 200);
      assert.equal(await server.waitForCode(), "yt-auth-code");
      assert.equal((await fetch(`${base}/?code=yt-auth-code&state=yt-state-123`)).status, 409);
    } finally {
      await server.close();
    }

    const errServer = await startLoopbackCallbackServer({
      expectedState: "yt-err-state",
      timeoutMs: 5000,
    });
    try {
      const res = await fetch(
        `http://127.0.0.1:${errServer.port}/?state=yt-err-state&error=access_denied&error_description=%3Cscript%3Exss%3C%2Fscript%3E`,
      );
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.equal(html.includes("<script>"), false);
      assert.ok(html.includes("&lt;script&gt;xss&lt;/script&gt;"));
      await assert.rejects(() => errServer.waitForCode(), /xss/);
    } finally {
      await errServer.close();
    }
  });

  it("completes desktop loopback login via CLI, saves credentials at 0600, and hides secrets", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-home-"));
    dirs.push(home);
    const clientFile = await asset(
      "youtube-client.json",
      JSON.stringify({
        installed: {
          client_id: "999999.apps.googleusercontent.com",
          client_secret: "GOCSPX-client-secret-never-printed",
        },
      }),
    );

    // Arg parser checks
    assert.throws(() => parseYouTubeLoginArgs(["--unknown"]), CliUsageError);
    assert.throws(() => parseYouTubeLoginArgs(["--timeoutSec", "0"]), CliUsageError);
    assert.throws(
      () => parseYouTubeLoginArgs(["--readonly", "--scopes", YOUTUBE_DEFAULT_SCOPE]),
      CliUsageError,
    );
    assert.throws(
      () =>
        parseYouTubeLoginArgs([
          "--client-file",
          clientFile,
          "--scopes",
          "https://www.googleapis.com/auth/cloud-platform",
        ]),
      ToolError,
    );

    const helpOut: string[] = [];
    assert.equal(
      await runYouTubeLogin(["--help"], {
        env: { OPS_HOME: home },
        stdout: (l) => helpOut.push(l),
        stderr: () => {},
      }),
      0,
    );
    assert.match(helpOut.join("\n"), /ops google youtube-login/);

    assert.equal(
      await runYouTubeLogin([], {
        env: { OPS_HOME: home },
        stdout: () => {},
        stderr: () => {},
      }),
      2,
    );

    const secretAccess = "ya29.yt-access-token-secret-123";
    const secretRefresh = "1//0g-yt-refresh-token-secret-456";
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    let opened = false;
    let seenCodeChallenge = "";
    let seenVerifier = "";

    const fetchImpl: FetchLike = async (url, init) => {
      assert.equal(url, "https://oauth2.googleapis.com/token");
      const params = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(params.get("grant_type"), "authorization_code");
      assert.equal(params.get("client_id"), "999999.apps.googleusercontent.com");
      assert.equal(params.get("client_secret"), "GOCSPX-client-secret-never-printed");
      assert.equal(params.get("code"), "yt-code-99");
      seenVerifier = params.get("code_verifier") ?? "";
      return tokenJsonResponse({
        access_token: secretAccess,
        refresh_token: secretRefresh,
        expires_in: 3600,
        scope: YOUTUBE_DEFAULT_SCOPE,
      });
    };

    const exitCode = await runYouTubeLogin(
      ["--client-file", clientFile, "--no-open", "--timeoutSec", "5"],
      {
        env: { OPS_HOME: home },
        nowMs: () => 1_750_000_000_000,
        fetchImpl,
        openBrowser: () => {
          opened = true;
        },
        stdout: (line) => {
          stdoutLines.push(line);
          const m = line.match(/^OPS_GOOGLE_YOUTUBE_AUTH_URL=(.+)$/);
          if (m?.[1]) {
            const authUrl = new URL(m[1]);
            seenCodeChallenge = authUrl.searchParams.get("code_challenge") ?? "";
            assert.equal(authUrl.searchParams.get("scope"), YOUTUBE_DEFAULT_SCOPE);
            const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
            const state = authUrl.searchParams.get("state") ?? "";
            assert.ok(redirectUri.startsWith("http://127.0.0.1:"));
            void fetch(`${redirectUri}/?code=yt-code-99&state=${encodeURIComponent(state)}`);
          }
        },
        stderr: (line) => stderrLines.push(line),
      },
    );

    assert.equal(exitCode, 0);
    assert.equal(opened, false);
    assert.equal(createHash("sha256").update(seenVerifier).digest("base64url"), seenCodeChallenge);
    const combinedLogs = [...stdoutLines, ...stderrLines].join("\n");
    assert.equal(combinedLogs.includes(secretAccess), false);
    assert.equal(combinedLogs.includes(secretRefresh), false);
    assert.equal(combinedLogs.includes("GOCSPX-client-secret-never-printed"), false);

    const storePath = youtubeCredentialsPath({ OPS_HOME: home });
    assert.ok(existsSync(storePath));
    if (platform() !== "win32") {
      assert.equal(statSync(storePath).mode & 0o777, 0o600);
    }
    const stored = readYouTubeCredentials({ OPS_HOME: home });
    assert.ok(stored);
    assert.equal(stored.accessToken, secretAccess);
    assert.equal(stored.refreshToken, secretRefresh);
    assert.deepEqual(stored.scopes, [YOUTUBE_DEFAULT_SCOPE]);
  });

  it("silently refreshes expiring YouTube tokens with single-flight locking and redacts secrets on error", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-refresh-"));
    dirs.push(home);
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;

    // Missing credentials fails fast
    await assert.rejects(
      () => ensureYouTubeAccessToken({ env, nowMs: () => now }),
      (err: unknown) => err instanceof ToolError && /ops google youtube-login/.test(err.message),
    );

    // Valid token returns without hitting network
    writeYouTubeCredentials(
      {
        version: 1,
        type: "youtube_oauth_desktop",
        clientId: "123.apps.googleusercontent.com",
        clientSecret: "GOCSPX-refresh-secret",
        scopes: [YOUTUBE_DEFAULT_SCOPE],
        accessToken: "ya29.still-valid",
        refreshToken: "1//rt-valid",
        expiresAt: now + 3_600_000,
        updatedAt: now,
      },
      env,
    );
    let calls = 0;
    const valid = await ensureYouTubeAccessToken({
      env,
      nowMs: () => now,
      fetchImpl: async () => {
        calls += 1;
        return tokenJsonResponse({}, 500);
      },
    });
    assert.equal(valid, "ya29.still-valid");
    assert.equal(calls, 0);

    // Expiring token triggers single-flight refresh and persists new access token
    writeYouTubeCredentials(
      {
        version: 1,
        type: "youtube_oauth_desktop",
        clientId: "123.apps.googleusercontent.com",
        clientSecret: "GOCSPX-refresh-secret",
        scopes: [YOUTUBE_DEFAULT_SCOPE],
        accessToken: "ya29.expiring-soon",
        refreshToken: "1//rt-existing",
        expiresAt: now + TOKEN_EXPIRY_BUFFER_MS - 10_000,
        updatedAt: now,
      },
      env,
    );
    const fetchRefresh: FetchLike = async (_url, init) => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 15));
      const body = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(body.get("grant_type"), "refresh_token");
      assert.equal(body.get("refresh_token"), "1//rt-existing");
      assert.equal(body.get("client_secret"), "GOCSPX-refresh-secret");
      return tokenJsonResponse({
        access_token: "ya29.brand-new",
        expires_in: 3600,
      });
    };
    const [t1, t2] = await Promise.all([
      ensureYouTubeAccessToken({ env, nowMs: () => now, fetchImpl: fetchRefresh }),
      ensureYouTubeAccessToken({ env, nowMs: () => now, fetchImpl: fetchRefresh }),
    ]);
    assert.equal(t1, "ya29.brand-new");
    assert.equal(t2, "ya29.brand-new");
    assert.equal(calls, 1);
    assert.equal(readYouTubeCredentials(env)?.accessToken, "ya29.brand-new");
    assert.equal(readYouTubeCredentials(env)?.refreshToken, "1//rt-existing");

    // Revoked refresh token fails cleanly without leaking secrets
    await assert.rejects(
      () =>
        refreshYouTubeCredentials({
          force: true,
          env,
          nowMs: () => now,
          fetchImpl: async () =>
            tokenJsonResponse(
              {
                error: "invalid_grant",
                error_description: "Token 1//rt-existing for GOCSPX-refresh-secret revoked",
              },
              400,
            ),
        }),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("invalid_grant") &&
        err.message.includes("ops google youtube-login") &&
        !err.message.includes("1//rt-existing") &&
        !err.message.includes("GOCSPX-refresh-secret"),
    );

    // Direct loginYouTubeDesktop rejects token response missing refresh_token
    await assert.rejects(
      () =>
        loginYouTubeDesktop({
          client: { clientId: "123.apps.googleusercontent.com" },
          env,
          timeoutMs: 5000,
          fetchImpl: async () =>
            tokenJsonResponse({ access_token: "ya29.no-rt", expires_in: 3600 }),
          onAuthorizeUrl: (authUrl) => {
            const parsed = new URL(authUrl);
            const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
            const state = parsed.searchParams.get("state") ?? "";
            void fetch(`${redirectUri}/?code=code-no-rt&state=${encodeURIComponent(state)}`);
          },
        }),
      /did not return a refresh_token/,
    );
  });

  it("reports YouTube readiness cleanly when disconnected and supports public channel discovery without upload OAuth (RPT-0049)", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-readiness-"));
    dirs.push(home);
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };

    // Disconnected returns structured readiness instead of throwing an unexpected error
    const readiness = await youtubeChannelReadiness({ env });
    assert.equal(readiness.connected, false);
    assert.equal(readiness.publicLookupAvailable, true);
    assert.equal(readiness.publicApiKeyConfigured, false);
    assert.match(readiness.setupCommand, /ops google youtube-login/);

    // Expired/revoked stored refresh token (7-day Testing OAuth expiry) also returns structured readiness instead of throwing
    const expiredHome = await mkdtemp(join(tmpdir(), "ops-yt-expired-readiness-"));
    dirs.push(expiredHome);
    const expiredCredDir = join(expiredHome, "google", "youtube");
    await mkdir(expiredCredDir, { recursive: true });
    await writeFile(
      join(expiredCredDir, "credentials.json"),
      JSON.stringify({
        clientId: "123.apps.googleusercontent.com",
        clientSecret: "GOCSPX-secret-val",
        refreshToken: "1//expired-rt-secret",
        accessToken: "ya29.expired-at",
        expiresAt: "2020-01-01T00:00:00.000Z",
        scopes: ["https://www.googleapis.com/auth/youtube.force-ssl"],
      }),
      "utf8",
    );
    const expiredReadiness = await youtubeChannelReadiness({
      env: { OPS_HOME: expiredHome },
      fetchImpl: async () =>
        Response.json(
          {
            error: "invalid_grant",
            error_description: "Token 1//expired-rt-secret has been expired or revoked.",
          },
          { status: 400 },
        ),
    });
    assert.equal(expiredReadiness.connected, false);
    assert.equal("expired" in expiredReadiness && expiredReadiness.expired, true);
    assert.equal(expiredReadiness.publicLookupAvailable, true);
    assert.equal(JSON.stringify(expiredReadiness).includes("1//expired-rt-secret"), false);
    assert.equal(JSON.stringify(expiredReadiness).includes("GOCSPX-secret-val"), false);

    // Public channel lookup via YOUTUBE_API_KEY works without OAuth and never leaks the key on error
    let capturedUrl = "";
    const apiResult = await lookupPublicYouTubeChannel(
      { handle: "@demo_channel" },
      {
        env: { ...env, YOUTUBE_API_KEY: "AIzaSecretKey123456" },
        fetchImpl: async (url) => {
          capturedUrl = String(url);
          return Response.json({
            items: [
              {
                id: channelId,
                snippet: {
                  title: "Demo Channel",
                  customUrl: "@demo_channel",
                  description: "Hello",
                },
                statistics: { subscriberCount: "42", videoCount: "3", viewCount: "1000" },
              },
            ],
          });
        },
      },
    );
    assert.match(capturedUrl, /forHandle=demo_channel/);
    assert.equal(apiResult.mode, "public");
    assert.equal(apiResult.source, "youtube_api_key");
    assert.equal(apiResult.channelId, channelId);
    assert.equal(apiResult.title, "Demo Channel");

    await assert.rejects(
      () =>
        lookupPublicYouTubeChannel(
          { channelId },
          {
            env: { ...env, YOUTUBE_API_KEY: "AIzaSecretKey123456" },
            fetchImpl: async () =>
              new Response(
                JSON.stringify({
                  error: {
                    code: 403,
                    status: "PERMISSION_DENIED",
                    errors: [{ reason: "accessNotConfigured" }],
                  },
                }),
                { status: 403 },
              ),
          },
        ),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("accessNotConfigured") &&
        !err.message.includes("AIzaSecretKey123456"),
    );

    // Zero-auth public Atom feed lookup by channelId
    const feedResult = await lookupPublicYouTubeChannel(
      { channelId },
      {
        env,
        fetchImpl: async (url) => {
          assert.equal(
            String(url),
            `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
          );
          return new Response(
            `<?xml version="1.0" encoding="UTF-8"?>
            <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
              <yt:channelId>${channelId}</yt:channelId>
              <title>Feed Channel &amp; Co</title>
              <entry>
                <yt:videoId>${videoId}</yt:videoId>
                <title>Launch Demo</title>
                <published>2026-12-20T00:00:00Z</published>
              </entry>
            </feed>`,
            { status: 200 },
          );
        },
      },
    );
    assert.equal(feedResult.source, "public_feed");
    assert.equal(feedResult.title, "Feed Channel & Co");
    assert.equal(feedResult.latestVideos[0]?.videoId, videoId);

    // Zero-auth public handle page discovery
    const handleResult = await lookupPublicYouTubeChannel(
      { handle: "demo_handle" },
      {
        env,
        fetchImpl: async (url) => {
          assert.equal(String(url), "https://www.youtube.com/@demo_handle");
          return new Response(
            `<html><head>
              <link rel="canonical" href="https://www.youtube.com/channel/${channelId}">
              <meta property="og:title" content="Handle Channel">
              <meta name="description" content="Public bio">
            </head></html>`,
            { status: 200 },
          );
        },
      },
    );
    assert.equal(handleResult.source, "public_page");
    assert.equal(handleResult.channelId, channelId);
    assert.equal(handleResult.title, "Handle Channel");
    assert.equal(handleResult.handle, "@demo_handle");
  });

  it("returns HTTP 500 failure HTML to the browser when token exchange fails instead of reporting success", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-cb-fail-"));
    dirs.push(home);
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    let callbackResponse: { status: number; body: string } | undefined;

    await assert.rejects(
      () =>
        loginYouTubeDesktop({
          client: {
            clientId: "123.apps.googleusercontent.com",
            clientSecret: "GOCSPX-super-secret-value",
          },
          env,
          timeoutMs: 5000,
          fetchImpl: async () =>
            tokenJsonResponse(
              {
                error: "invalid_request",
                error_description: "client_secret is missing for GOCSPX-super-secret-value",
              },
              400,
            ),
          onAuthorizeUrl: (authUrl) => {
            const parsed = new URL(authUrl);
            const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
            const state = parsed.searchParams.get("state") ?? "";
            void fetch(`${redirectUri}/?code=yt-fail-code&state=${encodeURIComponent(state)}`).then(
              async (res) => {
                callbackResponse = { status: res.status, body: await res.text() };
              },
            );
          },
        }),
      (err: unknown) => err instanceof ToolError && err.message.includes("invalid_request"),
    );

    await new Promise((r) => setTimeout(r, 30));
    assert.ok(callbackResponse);
    assert.equal(callbackResponse.status, 500);
    assert.match(callbackResponse.body, /YouTube sign-in failed/);
    assert.equal(callbackResponse.body.includes("succeeded"), false);
    assert.equal(callbackResponse.body.includes("GOCSPX-super-secret-value"), false);
  });

  it("rejects keyring-only gogcli credentials.json before opening browser and caches --client-file once for future runs", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-cache-"));
    dirs.push(home);
    const gogDir = join(home, "gogcli");
    await mkdir(gogDir, { recursive: true });
    // Default gogcli stores only client_id in credentials.json (client_secret lives in OS keyring)
    await writeFile(
      join(gogDir, "credentials.json"),
      JSON.stringify({ client_id: "777777.apps.googleusercontent.com" }),
    );

    let opened = false;
    const keyringErrs: string[] = [];
    const keyringExit = await runYouTubeLogin(["--timeoutSec", "5"], {
      env: { OPS_HOME: home, GOG_HOME: gogDir },
      openBrowser: () => {
        opened = true;
      },
      stdout: () => {},
      stderr: (l) => keyringErrs.push(l),
    });
    assert.equal(keyringExit, 2);
    assert.equal(opened, false);
    assert.match(keyringErrs.join("\n"), /OS keyring/);
    assert.match(keyringErrs.join("\n"), /--client-file/);

    // First run with explicit --client-file caches ~/.ops/google/youtube/client.json (mode 0600)
    const fullClient = await asset(
      "full-desktop-client.json",
      JSON.stringify({
        installed: {
          client_id: "888888.apps.googleusercontent.com",
          client_secret: "GOCSPX-cached-desktop-secret",
        },
      }),
    );
    const env: NodeJS.ProcessEnv = { OPS_HOME: home, GOG_HOME: gogDir };
    const completeCallback = (line: string) => {
      const m = line.match(/^OPS_GOOGLE_YOUTUBE_AUTH_URL=(.+)$/);
      if (m?.[1]) {
        const authUrl = new URL(m[1]);
        const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
        const state = authUrl.searchParams.get("state") ?? "";
        void fetch(`${redirectUri}/?code=cached-code&state=${encodeURIComponent(state)}`);
      }
    };
    const tokenMock: FetchLike = async (_url, init) => {
      const params = new URLSearchParams(String(init?.body ?? ""));
      assert.equal(params.get("client_id"), "888888.apps.googleusercontent.com");
      assert.equal(params.get("client_secret"), "GOCSPX-cached-desktop-secret");
      return tokenJsonResponse({
        access_token: "ya29.cached-access",
        refresh_token: "1//cached-refresh",
        expires_in: 3600,
        scope: YOUTUBE_DEFAULT_SCOPE,
      });
    };

    const firstExit = await runYouTubeLogin(
      ["--client-file", fullClient, "--no-open", "--timeoutSec", "5"],
      { env, fetchImpl: tokenMock, stdout: completeCallback, stderr: () => {} },
    );
    assert.equal(firstExit, 0);
    assert.ok(existsSync(youtubeClientPath(env)));

    // Second run with NO --client-file reuses ~/.ops/google/youtube/client.json automatically
    const secondStderr: string[] = [];
    const secondExit = await runYouTubeLogin(["--no-open", "--timeoutSec", "5"], {
      env,
      fetchImpl: tokenMock,
      stdout: completeCallback,
      stderr: (l) => secondStderr.push(l),
    });
    assert.equal(secondExit, 0);
    assert.match(secondStderr.join("\n"), /saved YouTube OAuth client/);
  });

  it("auto-reuses gogcli flat credentials.json in runYouTubeLogin when client_secret is present", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-gog-reuse-"));
    dirs.push(home);
    const gogDir = join(home, "gogcli");
    await mkdir(gogDir, { recursive: true });
    await writeFile(
      join(gogDir, "credentials.json"),
      JSON.stringify({
        client_id: "777777.apps.googleusercontent.com",
        client_secret: "GOCSPX-gog-reused-secret",
      }),
    );

    const stderrLines: string[] = [];
    const exitCode = await runYouTubeLogin(["--no-open", "--timeoutSec", "5"], {
      env: { OPS_HOME: home, GOG_HOME: gogDir },
      nowMs: () => 1_750_000_000_000,
      fetchImpl: async (_url, init) => {
        const params = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(params.get("client_id"), "777777.apps.googleusercontent.com");
        assert.equal(params.get("client_secret"), "GOCSPX-gog-reused-secret");
        return tokenJsonResponse({
          access_token: "ya29.gog-reused-access",
          refresh_token: "1//gog-reused-refresh",
          expires_in: 3600,
          scope: YOUTUBE_DEFAULT_SCOPE,
        });
      },
      stdout: (line) => {
        const m = line.match(/^OPS_GOOGLE_YOUTUBE_AUTH_URL=(.+)$/);
        if (m?.[1]) {
          const authUrl = new URL(m[1]);
          const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
          const state = authUrl.searchParams.get("state") ?? "";
          void fetch(`${redirectUri}/?code=gog-code&state=${encodeURIComponent(state)}`);
        }
      },
      stderr: (line) => stderrLines.push(line),
    });

    assert.equal(exitCode, 0);
    assert.ok(stderrLines.some((l) => l.includes("Reusing Desktop OAuth client from gogcli")));
    assert.equal(
      readYouTubeCredentials({ OPS_HOME: home })?.clientId,
      "777777.apps.googleusercontent.com",
    );
  });

  it("formats ops google status and exposes ops google CLI subcommands + unknown command errors", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-google-cli-"));
    dirs.push(home);
    const gogDir = join(home, "gogcli");
    await mkdir(gogDir, { recursive: true });
    await writeFile(
      join(gogDir, "credentials.json"),
      JSON.stringify({ client_id: "111.apps.googleusercontent.com" }),
    );
    const env: NodeJS.ProcessEnv = { OPS_HOME: home, GOG_HOME: gogDir };

    const disconnected = formatGoogleStatusReport(env, 1_750_000_000_000, {
      probeGogAccounts: () => ({
        installed: true,
        accounts: [{ email: "demo@example.com", valid: true, services: ["gmail", "drive"] }],
      }),
    });
    assert.match(disconnected.lines.join("\n"), /demo@example\.com \[gmail,drive\]/);
    assert.match(disconnected.lines.join("\n"), /OS keyring/);
    assert.match(
      disconnected.lines.join("\n"),
      /not connected \(optional; run `ops google youtube-login`\)/,
    );
    assert.equal(
      (disconnected.json.youtube as { gogClientKeyringOnly: boolean }).gogClientKeyringOnly,
      true,
    );

    writeYouTubeCredentials(
      {
        version: 1,
        type: "youtube_oauth_desktop",
        clientId: "111.apps.googleusercontent.com",
        clientSecret: "GOCSPX-stored-secret",
        scopes: [YOUTUBE_DEFAULT_SCOPE],
        accessToken: "ya29.active",
        refreshToken: "1//rt",
        expiresAt: 1_750_003_600_000,
        updatedAt: 1_750_000_000_000,
      },
      env,
    );
    const connected = formatGoogleStatusReport(env, 1_750_000_000_000, {
      probeGogAccounts: () => ({ installed: true, accounts: [] }),
    });
    assert.match(connected.lines.join("\n"), /youtube\s+connected \(youtube\.force-ssl/);
    assert.match(connected.lines.join("\n"), /reused from youtube credentials/);

    const opsScript = resolve(import.meta.dirname, "..", "scripts", "ops.ts");
    const runOps = (args: string[]) =>
      spawnSync(process.execPath, [opsScript, ...args], {
        encoding: "utf8",
        env: { ...process.env, OPS_HOME: home, GOG_HOME: gogDir },
      });

    const help = runOps(["google", "--help"]);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /ops google login/);
    assert.match(help.stdout, /ops google youtube-login/);
    assert.match(help.stdout, /ops google status/);

    const statusJson = runOps(["google", "status", "--json"]);
    assert.equal(statusJson.status, 0);
    const parsedStatus = JSON.parse(statusJson.stdout) as {
      gog: { clientFileExists: boolean };
      youtube: { connected: boolean };
    };
    assert.equal(parsedStatus.gog.clientFileExists, true);
    assert.equal(parsedStatus.youtube.connected, true);

    const badEmail = runOps(["google", "login", "demo-user", "--with-youtube"]);
    assert.equal(badEmail.status, 64);
    assert.match(badEmail.stderr, /Invalid Google account email "demo-user"/);
    assert.match(badEmail.stderr, /demo-user@gmail\.com/);

    const ytFlagWithoutSwitch = runOps(["google", "login", "demo@example.com", "--readonly"]);
    assert.equal(ytFlagWithoutSwitch.status, 64);
    assert.match(ytFlagWithoutSwitch.stderr, /require --with-youtube/);

    const unknownTop = runOps(["nonexistent-subcommand"]);
    assert.equal(unknownTop.status, 64);
    assert.match(unknownTop.stderr, /Unknown command "nonexistent-subcommand"/);
  });
});

describe("YouTube public discovery, status polling, thumbnail upload, and deletion (RPT-0063, RPT-0065, RPT-0068, RPT-0069, RPT-0071)", () => {
  it("preserves the UC prefix when YouTube public Atom feeds omit leading UC (RPT-0065)", async () => {
    const bare22 = "a".repeat(22);
    const full24 = `UC${bare22}`;
    const parsedStripped = parseAtomFeed(
      `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
        <yt:channelId>${bare22}</yt:channelId>
        <title>Stripped Feed</title>
      </feed>`,
      full24,
    );
    assert.equal(parsedStripped.channelId, full24);
    assert.equal(parsedStripped.channelUrl, `https://www.youtube.com/channel/${full24}`);

    // Even a 22-char bare ID starting with "UC" (from a 24-char UCUC... channel) receives the leading UC
    const bareStartingWithUc = `UC${"b".repeat(20)}`;
    const fullUcUc = `UC${bareStartingWithUc}`;
    const parsedUcUc = parseAtomFeed(
      `<feed><yt:channelId>${bareStartingWithUc}</yt:channelId><title>UCUC</title></feed>`,
      fullUcUc,
    );
    assert.equal(parsedUcUc.channelId, fullUcUc);
    assert.equal(parsedUcUc.channelUrl, `https://www.youtube.com/channel/${fullUcUc}`);

    // Already-prefixed 24-char ID is preserved as-is, and malformed/missing tag falls back to channelId arg
    assert.equal(
      parseAtomFeed(`<feed><yt:channelId>${full24}</yt:channelId></feed>`, full24).channelId,
      full24,
    );
    assert.equal(parseAtomFeed(`<feed><title>No tag</title></feed>`, full24).channelId, full24);

    const home = await mkdtemp(join(tmpdir(), "ops-yt-atom-uc-"));
    dirs.push(home);
    const feedRes = await lookupPublicYouTubeChannel(
      { channelId: full24 },
      {
        env: { OPS_HOME: home },
        fetchImpl: async () =>
          new Response(`<feed><yt:channelId>${bare22}</yt:channelId><title>Live</title></feed>`, {
            status: 200,
          }),
      },
    );
    assert.equal(feedRes.channelId, full24);
    assert.equal(feedRes.channelUrl, `https://www.youtube.com/channel/${full24}`);
  });

  it("extracts channel IDs from RSS links, JSON-escaped channel paths, browseId, and consent-bypassed @handle HTML (RPT-0063)", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-handle-html-"));
    dirs.push(home);
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const rssId = `UC${"r".repeat(22)}`;
    const escapedId = `UC${"e".repeat(22)}`;
    const browseId = `UC${"b".repeat(22)}`;

    assert.equal(
      extractChannelIdFromHandleHtml(
        `<link rel="alternate" type="application/rss+xml" title="RSS" href="https://www.youtube.com/feeds/videos.xml?channel_id=${rssId}">`,
      ),
      rssId,
    );
    assert.equal(
      extractChannelIdFromHandleHtml(
        `<link href="https://www.youtube.com/feeds/videos.xml?channel_id=${rssId}" rel="alternate" type="application/rss+xml">`,
      ),
      rssId,
    );
    assert.equal(
      extractChannelIdFromHandleHtml(
        `<script>var ytInitialData = {"metadata":{"canonicalBaseUrl":"\\/channel\\/${escapedId}"}};</script>`,
      ),
      escapedId,
    );
    assert.equal(
      extractChannelIdFromHandleHtml(
        `<script>var ytInitialData = {"header":{"pageHeaderRenderer":{"browseId":"${browseId}"}}};</script>`,
      ),
      browseId,
    );

    let seenCookie = "";
    const resolved = await lookupPublicYouTubeChannel(
      { handle: "@creator_dev" },
      {
        env,
        fetchImpl: async (_url, init) => {
          seenCookie = new Headers(init?.headers).get("cookie") ?? "";
          return new Response(
            `<!doctype html><html><head>
              <meta property="og:title" content="Creator Dev">
              <link rel="alternate" type="application/rss+xml" title="RSS" href="https://www.youtube.com/feeds/videos.xml?channel_id=${rssId}">
            </head><body><script>{"browseId":"${browseId}"}</script></body></html>`,
            { status: 200 },
          );
        },
      },
    );
    assert.match(seenCookie, /SOCS=CAI/);
    assert.match(seenCookie, /CONSENT=YES\+/);
    assert.equal(resolved.channelId, rssId);
    assert.equal(resolved.channelUrl, `https://www.youtube.com/channel/${rssId}`);
    assert.equal(resolved.title, "Creator Dev");
  });

  it("distinguishes absent or deleted YouTube videos from channel ownership mismatch (RPT-0071)", async () => {
    const otherChannel = `UC${"z".repeat(22)}`;

    const absent = mock(channel(), Response.json({ items: [] }));
    await assert.rejects(
      () => absent.client.inspect(channelId, videoId),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message ===
          `YouTube video ${videoId} was not found or is unavailable (it may have been deleted in YouTube Studio).`,
    );

    const mismatch = mock(
      channel(),
      Response.json({
        items: [
          {
            id: videoId,
            snippet: { channelId: otherChannel, title: "Foreign Video" },
            status: { privacyStatus: "private", uploadStatus: "processed" },
          },
        ],
      }),
    );
    await assert.rejects(
      () => mismatch.client.inspect(channelId, videoId),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message === "Video does not belong to the selected YouTube channel",
    );
  });

  it("polls uploadStatus until processing leaves 'uploaded' or bounds timeout cleanly (RPT-0068)", async () => {
    let clock = 1_000_000;
    const sleeps: number[] = [];
    const { client, calls } = mock(
      channel(),
      video({ uploadStatus: "uploaded" }),
      video({ uploadStatus: "uploaded" }),
      video({ uploadStatus: "processed" }),
      tracks(),
    );
    const ready = await client.inspect(channelId, videoId, {
      waitForProcessing: true,
      timeoutSec: 30,
      pollIntervalMs: 4_000,
      nowMs: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    assert.equal(ready.status.uploadStatus, "processed");
    assert.equal(ready.timedOut, false);
    assert.deepEqual(sleeps, [4_000, 4_000]);
    // 1 channel call + 3 video polls + 1 captions call at completion
    assert.equal(calls.length, 5);

    // Timeout returns latest 'uploaded' status with timedOut: true
    let timeoutClock = 2_000_000;
    const slow = mock(
      channel(),
      video({ uploadStatus: "uploaded" }),
      video({ uploadStatus: "uploaded" }),
      video({ uploadStatus: "uploaded" }),
      tracks(),
    );
    const timedOut = await slow.client.inspect(channelId, videoId, {
      waitForProcessing: true,
      timeoutSec: 5,
      pollIntervalMs: 3_000,
      nowMs: () => timeoutClock,
      sleep: async (ms) => {
        timeoutClock += ms;
      },
    });
    assert.equal(timedOut.status.uploadStatus, "uploaded");
    assert.equal(timedOut.timedOut, true);

    await assert.rejects(
      () => mock().client.inspect(channelId, videoId, { waitForProcessing: true, timeoutSec: 3 }),
      /between 5 and 120/,
    );
    await assert.rejects(
      () => mock().client.inspect(channelId, videoId, { waitForProcessing: true, timeoutSec: 121 }),
      /between 5 and 120/,
    );
  });

  it("validates ownership, path fencing, ~/.ops block, and PNG/JPEG magic bytes for google_youtube_thumbnail (RPT-0068)", async () => {
    const home = await mkdtemp(join(tmpdir(), "ops-yt-thumb-home-"));
    const allowedDir = await mkdtemp(join(tmpdir(), "ops-yt-thumb-allowed-"));
    const outsideDir = await mkdtemp(join(tmpdir(), "ops-yt-thumb-outside-"));
    dirs.push(home, allowedDir, outsideDir);

    const pngBytes = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(64, 0x11),
    ]);
    const jpegBytes = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.alloc(64, 0x22),
    ]);
    const pngFile = join(allowedDir, "cover.png");
    const jpegFile = join(allowedDir, "cover.jpg");
    const badMagicFile = join(allowedDir, "fake.png");
    const hugeFile = join(allowedDir, "huge.png");
    const outsideFile = join(outsideDir, "outside.png");
    const opsHomeFile = join(home, "credentials.png");
    await writeFile(pngFile, pngBytes);
    await writeFile(jpegFile, jpegBytes);
    await writeFile(badMagicFile, "<html>not an image</html>");
    await writeFile(
      hugeFile,
      Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(2 * 1024 * 1024),
      ]),
    );
    await writeFile(outsideFile, pngBytes);
    await writeFile(opsHomeFile, pngBytes);

    // Path fencing & ~/.ops blocking
    assert.throws(
      () => checkYouTubeUploadPath(outsideFile, [allowedDir], { OPS_HOME: home }),
      /outside providers\.google\.scope\.allowedRoots/,
    );
    assert.throws(
      () => checkYouTubeUploadPath(opsHomeFile, undefined, { OPS_HOME: home }),
      /ops home directory/,
    );
    await assert.rejects(
      callTool(
        google,
        google.tools,
        "google_youtube_thumbnail",
        { channelId, videoId, file: outsideFile },
        deepMerge(loadConfig(), {
          providers: { google: { scope: { allowedRoots: [allowedDir] } } },
        }),
      ),
      /Scope policy:.*allowedRoots/,
    );

    // Invalid magic bytes & > 2 MB rejected before hitting thumbnails/set
    const badMagicMock = mock(channel(), video());
    await assert.rejects(
      () =>
        badMagicMock.client.thumbnail(channelId, videoId, badMagicFile, {
          allowedRoots: [allowedDir],
          env: { OPS_HOME: home },
        }),
      /PNG or JPEG thumbnail \(invalid magic bytes\)/,
    );
    assert.equal(badMagicMock.calls.length, 2);

    const hugeMock = mock(channel(), video());
    await assert.rejects(
      () =>
        hugeMock.client.thumbnail(channelId, videoId, hugeFile, {
          allowedRoots: [allowedDir],
          env: { OPS_HOME: home },
        }),
      /up to 2 MB/,
    );
    assert.equal(hugeMock.calls.length, 2);

    // Valid PNG upload
    const pngUpload = mock(
      channel(),
      video(),
      Response.json({
        items: [{ maxres: { url: "https://i.ytimg.com/vi/abcdefghijk/maxresdefault.jpg" } }],
      }),
    );
    const pngOut = await pngUpload.client.thumbnail(channelId, videoId, pngFile, {
      allowedRoots: [allowedDir],
      env: { OPS_HOME: home },
    });
    assert.equal(pngOut.mimeType, "image/png");
    assert.equal(pngOut.bytes, pngBytes.byteLength);
    assert.equal(pngOut.thumbnailUrl, "https://i.ytimg.com/vi/abcdefghijk/maxresdefault.jpg");
    assert.equal(
      pngUpload.calls[2]?.url,
      `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${videoId}`,
    );
    assert.equal(pngUpload.calls[2]?.options.method, "POST");
    assert.equal(new Headers(pngUpload.calls[2]?.options.headers).get("content-type"), "image/png");

    // Valid JPEG upload
    const jpegUpload = mock(
      channel(),
      video(),
      Response.json({
        items: [{ default: { url: "https://i.ytimg.com/vi/abcdefghijk/default.jpg" } }],
      }),
    );
    const jpegOut = await jpegUpload.client.thumbnail(channelId, videoId, jpegFile, {
      allowedRoots: [allowedDir],
      env: { OPS_HOME: home },
    });
    assert.equal(jpegOut.mimeType, "image/jpeg");
    assert.equal(
      new Headers(jpegUpload.calls[2]?.options.headers).get("content-type"),
      "image/jpeg",
    );
  });

  it("enforces privileged gating, typed confirmation, and channel ownership for google_youtube_delete (RPT-0069)", async () => {
    await assert.rejects(
      callTool(
        google,
        google.tools,
        "google_youtube_delete",
        { channelId, videoId, confirm: `delete-youtube:${videoId}` },
        deepMerge(loadConfig(), { providers: { google: { allowPrivileged: false } } }),
      ),
      /allowPrivileged is false/,
    );

    await assert.rejects(
      callTool(
        google,
        google.tools,
        "google_youtube_delete",
        { channelId, videoId, confirm: "delete-youtube:wrongvideo1" },
        deepMerge(loadConfig(), { providers: { google: { allowPrivileged: true } } }),
      ),
      /Confirmation mismatch.*delete-youtube:abcdefghijk/,
    );

    // Refuses to call DELETE if video belongs to a different channel
    const foreign = mock(
      channel(),
      Response.json({
        items: [
          {
            id: videoId,
            snippet: { channelId: `UC${"x".repeat(22)}`, title: "Foreign" },
            status: { privacyStatus: "private" },
          },
        ],
      }),
    );
    await assert.rejects(
      () => foreign.client.deleteVideo(channelId, videoId),
      /does not belong to the selected YouTube channel/,
    );
    assert.equal(foreign.calls.length, 2);

    // Verifies ownership and issues DELETE /youtube/v3/videos?id=<videoId>
    const ok = mock(
      channel(),
      Response.json({
        items: [
          {
            id: videoId,
            snippet: { channelId, title: "Obsolete Draft" },
            status: { privacyStatus: "private", uploadStatus: "processed" },
          },
        ],
      }),
      new Response(null, { status: 204 }),
    );
    const deleted = await ok.client.deleteVideo(channelId, videoId);
    assert.deepEqual(deleted, {
      channelId,
      videoId,
      deleted: true,
      title: "Obsolete Draft",
    });
    assert.equal(ok.calls[2]?.url, `https://www.googleapis.com/youtube/v3/videos?id=${videoId}`);
    assert.equal(ok.calls[2]?.options.method, "DELETE");
  });
});
