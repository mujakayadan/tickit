import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { deepMerge, loadConfig } from "../packages/core/config.ts";
import { callTool, toolsForTier } from "../packages/core/mcp-server.ts";
import type { Config } from "../packages/core/types.ts";
import {
  ATTACHMENT_CHUNK_BYTES,
  buildAuthorizeUrl,
  createPkceChallenge,
  ensureValidAccessToken,
  type FetchLike,
  graph,
  loginWithDeviceCode,
  loginWithPkce,
  type MsgraphConnection,
  type MsgraphConnectionsStore,
  msgraphStorePath,
  normalizeOAuthScopes,
  readConnectionsStore,
  refreshConnectionToken,
  resolveAppId,
  resolveTenant,
  startPkceCallbackServer,
  TOKEN_EXPIRY_BUFFER_MS,
  writeConnectionsStore,
} from "../plugins/ops-msgraph/client.ts";
import { ToolError } from "../plugins/ops-msgraph/lib/core/schema-helpers.ts";
import { CliUsageError, parseLoginArgs, runLogin } from "../plugins/ops-msgraph/login.ts";
import msgraph, {
  fileAttachments,
  resolveMailAttachments,
  simpleFileAttachment,
  validateContentId,
} from "../plugins/ops-msgraph/provider.ts";
import { REPO_ROOT } from "../scripts/lib.ts";
import { formatMsgraphStatusReport } from "../scripts/ops.ts";

const TEST_APP_ID = "11111111-2222-3333-4444-555555555555";
const tempDirs: string[] = [];

function makeTempDir(prefix = "ops-msgraph-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.fake-sig`;
}

function makeConnection(overrides: Partial<MsgraphConnection> = {}): MsgraphConnection {
  const now = Date.now();
  return {
    name: "alice@contoso.com",
    active: true,
    authType: "browser",
    appId: TEST_APP_ID,
    tenant: "organizations",
    identityName: "alice@contoso.com",
    identityId: "oid-alice",
    identityTenantId: "tid-contoso",
    scopes: ["https://graph.microsoft.com/.default", "openid", "profile", "offline_access"],
    accessToken: "at-initial-secret-token-value",
    refreshToken: "rt-initial-secret-refresh-value",
    expiresAt: now + 3_600_000,
    updatedAt: now,
    ...overrides,
  };
}

function seedStore(
  env: NodeJS.ProcessEnv,
  connections: MsgraphConnection[],
  extras: Partial<Omit<MsgraphConnectionsStore, "version" | "connections">> = {},
): string {
  return writeConnectionsStore(
    {
      version: 1,
      defaultAppId: extras.defaultAppId ?? connections[0]?.appId ?? TEST_APP_ID,
      defaultTenant: extras.defaultTenant ?? connections[0]?.tenant ?? "common",
      connections,
    },
    env,
  );
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): {
  ok: boolean;
  status: number;
  statusText: string;
  headers: Pick<Headers, "get">;
  text(): Promise<string>;
} {
  const h = new Headers(headers);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Error",
    headers: h,
    text: async () => (body === undefined ? "" : JSON.stringify(body)),
  };
}

function withMockGlobalFetch<T>(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    return handler(url, init);
  }) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = prevFetch;
  });
}

function withEnvOpsHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.OPS_HOME;
  process.env.OPS_HOME = home;
  return fn().finally(() => {
    if (prev === undefined) delete process.env.OPS_HOME;
    else process.env.OPS_HOME = prev;
  });
}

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

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ops-msgraph OAuth2 PKCE and device-code login", () => {
  it("generates S256 PKCE challenge and authorize URL with state and offline_access", () => {
    const pkce = createPkceChallenge();
    assert.equal(pkce.codeChallengeMethod, "S256");
    assert.ok(pkce.codeVerifier.length >= 43);
    assert.ok(pkce.state.length >= 24);
    const expected = createHash("sha256").update(pkce.codeVerifier).digest("base64url");
    assert.equal(pkce.codeChallenge, expected);

    const url = new URL(
      buildAuthorizeUrl({
        appId: TEST_APP_ID,
        tenant: "organization",
        redirectUri: "http://localhost:43210",
        codeChallenge: pkce.codeChallenge,
        state: pkce.state,
      }),
    );
    assert.equal(
      `${url.origin}${url.pathname}`,
      "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize",
    );
    assert.equal(url.searchParams.get("client_id"), TEST_APP_ID);
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("redirect_uri"), "http://localhost:43210");
    assert.equal(url.searchParams.get("code_challenge"), pkce.codeChallenge);
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("state"), pkce.state);
    assert.ok(url.searchParams.get("scope")?.includes("offline_access"));
  });

  it("enforces strict localhost callback checks (method, host, path, state, code, errors)", async () => {
    const server = await startPkceCallbackServer({
      expectedState: "expected-state-123",
      timeoutMs: 5000,
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;

      const postRes = await fetch(base, { method: "POST" });
      assert.equal(postRes.status, 405);

      const badHost = await rawHttpGet(
        server.port,
        "/?code=x&state=expected-state-123",
        "evil.example",
      );
      assert.equal(badHost, 403);

      const favRes = await fetch(`${base}/favicon.ico`);
      assert.equal(favRes.status, 204);

      const wrongPath = await fetch(`${base}/other`);
      assert.equal(wrongPath.status, 404);

      const badState = await fetch(`${base}/?code=abc&state=wrong-state`);
      assert.equal(badState.status, 403);

      const missingCode = await fetch(`${base}/?state=expected-state-123`);
      assert.equal(missingCode.status, 400);

      const okRes = await fetch(`${base}/?code=auth-code-ok&state=expected-state-123`);
      assert.equal(okRes.status, 200);
      assert.equal(await server.waitForCode(), "auth-code-ok");

      const replay = await fetch(`${base}/?code=auth-code-ok&state=expected-state-123`);
      assert.equal(replay.status, 409);
    } finally {
      await server.close();
    }

    const errServer = await startPkceCallbackServer({
      expectedState: "state-err",
      timeoutMs: 5000,
    });
    try {
      const res = await fetch(
        `http://127.0.0.1:${errServer.port}/?state=state-err&error=access_denied&error_description=%3Cscript%3Edenied%3C%2Fscript%3E`,
      );
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(!html.includes("<script>"));
      assert.ok(html.includes("&lt;script&gt;denied&lt;/script&gt;"));
      await assert.rejects(() => errServer.waitForCode(), /denied/);
    } finally {
      await errServer.close();
    }
  });

  it("exchanges PKCE code, saves connections.json at 0o600, and hides secrets from returned metadata", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;
    const accessToken = makeJwt({
      oid: "oid-1",
      tid: "tid-1",
      preferred_username: "ana@contoso.com",
    });
    const refreshToken = "rt-pkce-super-secret-value";
    const idToken = makeJwt({
      oid: "oid-1",
      tid: "tid-1",
      preferred_username: "ana@contoso.com",
    });

    const tokenRequests: { url: string; params: URLSearchParams }[] = [];
    let seenCodeChallenge = "";
    let seenVerifier = "";

    const fetchImpl: FetchLike = async (url, init) => {
      assert.equal(init?.method, "POST");
      const params = new URLSearchParams(String(init?.body ?? ""));
      tokenRequests.push({ url, params });
      seenVerifier = params.get("code_verifier") ?? "";
      return jsonResponse({
        access_token: accessToken,
        refresh_token: refreshToken,
        id_token: idToken,
        expires_in: 3600,
        scope: "https://graph.microsoft.com/.default offline_access",
      });
    };

    const summary = await loginWithPkce({
      appId: TEST_APP_ID,
      tenant: "organizations",
      env,
      nowMs: () => now,
      fetchImpl,
      timeoutMs: 5000,
      onAuthorizeUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        seenCodeChallenge = parsed.searchParams.get("code_challenge") ?? "";
        const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
        const state = parsed.searchParams.get("state") ?? "";
        assert.ok(redirectUri.startsWith("http://localhost:"));
        assert.equal(parsed.searchParams.get("code_challenge_method"), "S256");
        void fetch(`${redirectUri}/?code=pkce-code-99&state=${encodeURIComponent(state)}`);
      },
    });

    assert.equal(tokenRequests.length, 1);
    assert.equal(
      tokenRequests[0]?.url,
      "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
    );
    assert.equal(tokenRequests[0]?.params.get("grant_type"), "authorization_code");
    assert.equal(tokenRequests[0]?.params.get("code"), "pkce-code-99");
    assert.equal(tokenRequests[0]?.params.get("client_id"), TEST_APP_ID);
    assert.equal(createHash("sha256").update(seenVerifier).digest("base64url"), seenCodeChallenge);

    assert.equal(summary.name, "ana@contoso.com");
    assert.equal(summary.connectedAs, "ana@contoso.com");
    assert.equal(summary.active, true);
    assert.equal(summary.hasRefreshToken, true);
    const serializedSummary = JSON.stringify(summary);
    assert.equal(serializedSummary.includes(accessToken), false);
    assert.equal(serializedSummary.includes(refreshToken), false);

    const storeFile = msgraphStorePath(env);
    assert.ok(existsSync(storeFile));
    if (platform() !== "win32") {
      assert.equal(statSync(storeFile).mode & 0o777, 0o600);
    }

    const store = readConnectionsStore(env);
    assert.equal(store.defaultAppId, TEST_APP_ID);
    assert.equal(store.defaultTenant, "organizations");
    assert.equal(store.connections.length, 1);
    assert.equal(store.connections[0]?.accessToken, accessToken);
    assert.equal(store.connections[0]?.refreshToken, refreshToken);
    assert.equal(resolveAppId({ env }), TEST_APP_ID);
    assert.equal(resolveTenant({ env }), "organizations");
  });

  it("supports device-code fallback with authorization_pending and slow_down polling", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    let now = 1_750_000_000_000;
    const accessToken = makeJwt({ oid: "oid-dc", preferred_username: "dev@contoso.com" });
    const refreshToken = "rt-device-code-secret";
    const sleeps: number[] = [];
    let pollAttempt = 0;

    const fetchImpl: FetchLike = async (url) => {
      if (url.endsWith("/devicecode")) {
        return jsonResponse({
          device_code: "dc-secret-1",
          user_code: "ABCD-EFGH",
          verification_uri: "https://microsoft.com/devicelogin",
          expires_in: 900,
          interval: 2,
        });
      }
      pollAttempt += 1;
      if (pollAttempt === 1) return jsonResponse({ error: "authorization_pending" }, 400);
      if (pollAttempt === 2) return jsonResponse({ error: "slow_down" }, 400);
      return jsonResponse({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: 3600,
      });
    };

    let shownCode = "";
    const summary = await loginWithDeviceCode({
      appId: TEST_APP_ID,
      tenant: "common",
      env,
      nowMs: () => now,
      fetchImpl,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      onDeviceCode: ({ userCode }) => {
        shownCode = userCode;
      },
    });

    assert.equal(shownCode, "ABCD-EFGH");
    assert.deepEqual(sleeps, [2000, 2000, 7000]);
    assert.equal(summary.authType, "deviceCode");
    assert.equal(summary.name, "dev@contoso.com");
    assert.equal(JSON.stringify(summary).includes(refreshToken), false);
  });
});

describe("ops-msgraph silent refresh, single-flight concurrency, and cross-process re-read safety", () => {
  it("silently refreshes within expiry buffer, persists rotated refresh_token, and deduplicates concurrent calls", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        active: true,
        accessToken: "at-old-expiring",
        refreshToken: "rt-old-1",
        expiresAt: now + TOKEN_EXPIRY_BUFFER_MS - 10_000,
      }),
      makeConnection({
        name: "bob@outlook.com",
        active: false,
        accessToken: "at-bob",
        refreshToken: "rt-bob",
        expiresAt: now + 3_600_000,
      }),
    ]);

    let tokenCalls = 0;
    let graphCalls = 0;
    const seenGraphAuths: string[] = [];

    const fetchImpl: FetchLike = async (url, init) => {
      if (url.includes("/oauth2/v2.0/token")) {
        tokenCalls += 1;
        await new Promise((r) => setTimeout(r, 20));
        const body = new URLSearchParams(String(init?.body ?? ""));
        assert.equal(body.get("grant_type"), "refresh_token");
        assert.equal(body.get("refresh_token"), "rt-old-1");
        return jsonResponse({
          access_token: "at-rotated-2",
          refresh_token: "rt-rotated-2",
          expires_in: 3600,
        });
      }
      graphCalls += 1;
      seenGraphAuths.push(init?.headers?.Authorization ?? "");
      return jsonResponse({ value: [] });
    };

    const [r1, r2] = await Promise.all([
      graph({ path: "/me/messages" }, undefined, { env, nowMs: () => now, fetchImpl }),
      graph({ path: "/me/events" }, undefined, { env, nowMs: () => now, fetchImpl }),
    ]);

    assert.deepEqual(r1, { value: [] });
    assert.deepEqual(r2, { value: [] });
    assert.equal(tokenCalls, 1);
    assert.equal(graphCalls, 2);
    assert.deepEqual(seenGraphAuths, ["Bearer at-rotated-2", "Bearer at-rotated-2"]);

    const store = readConnectionsStore(env);
    const alice = store.connections.find((c) => c.name === "alice@contoso.com");
    const bob = store.connections.find((c) => c.name === "bob@outlook.com");
    assert.equal(alice?.accessToken, "at-rotated-2");
    assert.equal(alice?.refreshToken, "rt-rotated-2");
    assert.equal(alice?.expiresAt, now + 3_600_000);
    assert.equal(bob?.refreshToken, "rt-bob");
  });

  it("re-reads disk before refreshing so stale callers do not hit /token unnecessarily", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        accessToken: "at-already-refreshed-on-disk",
        refreshToken: "rt-already-refreshed-on-disk",
        expiresAt: now + 3_600_000,
      }),
    ]);

    let tokenCalls = 0;
    const conn = await refreshConnectionToken("alice@contoso.com", {
      env,
      nowMs: () => now,
      fetchImpl: async () => {
        tokenCalls += 1;
        return jsonResponse({ error: "unexpected" }, 500);
      },
    });

    assert.equal(tokenCalls, 0);
    assert.equal(conn.accessToken, "at-already-refreshed-on-disk");
    assert.equal(conn.refreshToken, "rt-already-refreshed-on-disk");
  });

  it("strips .default when combined with resource scopes so refresh avoids AADSTS70011", async () => {
    assert.deepEqual(
      normalizeOAuthScopes([
        "https://graph.microsoft.com/.default",
        "openid",
        "profile",
        "offline_access",
      ]),
      ["https://graph.microsoft.com/.default", "openid", "profile", "offline_access"],
    );
    assert.deepEqual(
      normalizeOAuthScopes([
        "https://graph.microsoft.com/.default",
        "openid",
        "profile",
        "https://graph.microsoft.com/User.Read",
        "https://graph.microsoft.com/Mail.ReadWrite",
      ]),
      [
        "openid",
        "profile",
        "https://graph.microsoft.com/User.Read",
        "https://graph.microsoft.com/Mail.ReadWrite",
        "offline_access",
      ],
    );

    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;
    seedStore(env, [
      makeConnection({
        name: "user@outlook.com",
        scopes: [
          "https://graph.microsoft.com/.default",
          "openid",
          "profile",
          "https://graph.microsoft.com/User.Read",
        ],
        accessToken: "at-expired",
        refreshToken: "rt-1",
        expiresAt: now - 60_000,
      }),
    ]);

    let sentScope = "";
    const conn = await refreshConnectionToken("user@outlook.com", {
      env,
      nowMs: () => now,
      fetchImpl: async (_url, init) => {
        const body = new URLSearchParams(String(init?.body ?? ""));
        sentScope = body.get("scope") ?? "";
        return jsonResponse({
          access_token: "at-fresh",
          refresh_token: "rt-fresh",
          expires_in: 3600,
          scope:
            "https://graph.microsoft.com/.default openid profile https://graph.microsoft.com/User.Read",
        });
      },
    });

    const sentParts = sentScope.split(" ");
    assert.ok(!sentParts.includes("https://graph.microsoft.com/.default"));
    assert.ok(sentParts.includes("https://graph.microsoft.com/User.Read"));
    assert.ok(sentParts.includes("offline_access"));
    assert.equal(conn.accessToken, "at-fresh");
    assert.equal(conn.refreshToken, "rt-fresh");
    assert.ok(!conn.scopes.includes("https://graph.microsoft.com/.default"));
  });

  it("recovers from an invalid_grant race when another process rotated the token on disk", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        accessToken: "at-expired",
        refreshToken: "rt-stale",
        expiresAt: now - 60_000,
      }),
    ]);

    const conn = await refreshConnectionToken("alice@contoso.com", {
      env,
      nowMs: () => now,
      fetchImpl: async () => {
        // Simulate another process completing rotation before our /token call returns invalid_grant.
        seedStore(env, [
          makeConnection({
            name: "alice@contoso.com",
            accessToken: "at-winner-from-other-process",
            refreshToken: "rt-winner-from-other-process",
            expiresAt: now + 3_600_000,
          }),
        ]);
        return jsonResponse(
          { error: "invalid_grant", error_description: "AADSTS70000: token redeemed" },
          400,
        );
      },
    });

    assert.equal(conn.accessToken, "at-winner-from-other-process");
    assert.equal(conn.refreshToken, "rt-winner-from-other-process");
  });

  it("preserves concurrent connection additions and switches made while refresh is in flight", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        active: true,
        accessToken: "at-alice-old",
        refreshToken: "rt-alice-old",
        expiresAt: now - 1000,
      }),
    ]);

    await refreshConnectionToken("alice@contoso.com", {
      env,
      nowMs: () => now,
      fetchImpl: async () => {
        // Another process adds bob and switches active connection while alice's refresh is in flight.
        seedStore(env, [
          makeConnection({
            name: "bob@outlook.com",
            active: true,
            accessToken: "at-bob",
            refreshToken: "rt-bob",
            expiresAt: now + 3_600_000,
          }),
          makeConnection({
            name: "alice@contoso.com",
            active: false,
            accessToken: "at-alice-old",
            refreshToken: "rt-alice-old",
            expiresAt: now - 1000,
          }),
        ]);
        return jsonResponse({
          access_token: "at-alice-new",
          refresh_token: "rt-alice-new",
          expires_in: 3600,
        });
      },
    });

    const store = readConnectionsStore(env);
    assert.equal(store.connections.length, 2);
    assert.equal(
      store.connections.find((c) => c.name === "alice@contoso.com")?.accessToken,
      "at-alice-new",
    );
    assert.equal(
      store.connections.find((c) => c.name === "alice@contoso.com")?.refreshToken,
      "rt-alice-new",
    );
    assert.equal(store.connections.find((c) => c.name === "bob@outlook.com")?.active, true);
  });
});

describe("ops-msgraph fast failures and secret redaction", () => {
  it("fails fast with ToolError on missing store or missing refresh token without network calls", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    let fetchCalls = 0;
    const fetchImpl: FetchLike = async () => {
      fetchCalls += 1;
      return jsonResponse({}, 500);
    };

    await assert.rejects(
      () => ensureValidAccessToken(undefined, { env, fetchImpl }),
      (err: unknown) => err instanceof ToolError && /ops msgraph login/.test(err.message),
    );

    seedStore(env, [
      makeConnection({
        name: "no-rt@contoso.com",
        accessToken: "at-expired-secret",
        refreshToken: "",
        expiresAt: 1_750_000_000_000 - 10_000,
      }),
    ]);
    await assert.rejects(
      () =>
        ensureValidAccessToken(undefined, {
          env,
          nowMs: () => 1_750_000_000_000,
          fetchImpl,
        }),
      (err: unknown) =>
        err instanceof ToolError &&
        /no refresh token/i.test(err.message) &&
        !err.message.includes("at-expired-secret"),
    );
    assert.equal(fetchCalls, 0);
  });

  it("fails fast on revoked refresh_token (invalid_grant) and Graph 401/403/429 without leaking tokens", async () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;
    const secretAt = "eyJ0eXAiOiJKV1QifQ.secretAccessTokenPayload.sig123456";
    const secretRt = "0.ARoA_secret_refresh_token_should_never_leak";

    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        accessToken: secretAt,
        refreshToken: secretRt,
        expiresAt: now - 1000,
      }),
    ]);

    await assert.rejects(
      () =>
        graph({ path: "/me" }, undefined, {
          env,
          nowMs: () => now,
          fetchImpl: async () =>
            jsonResponse(
              {
                error: "invalid_grant",
                error_description: `Token ${secretRt} expired\r\nTrace ID: 123`,
              },
              400,
            ),
        }),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("invalid_grant") &&
        err.message.includes("ops msgraph login") &&
        !err.message.includes(secretAt) &&
        !err.message.includes(secretRt),
    );

    // Seed valid token, then test 401 (one force refresh retry then fail), 403, and 429
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        accessToken: secretAt,
        refreshToken: secretRt,
        expiresAt: now + 3_600_000,
      }),
    ]);

    let tokenRefreshes = 0;
    const refreshedSecret = "at-refreshed-still-401-secret";
    await assert.rejects(
      () =>
        graph({ path: "/me" }, undefined, {
          env,
          nowMs: () => now,
          fetchImpl: async (url) => {
            if (url.includes("/oauth2/v2.0/token")) {
              tokenRefreshes += 1;
              return jsonResponse({
                access_token: refreshedSecret,
                refresh_token: "rt-refreshed-2",
                expires_in: 3600,
              });
            }
            return jsonResponse(
              { error: { code: "InvalidAuthenticationToken", message: `bad ${refreshedSecret}` } },
              401,
            );
          },
        }),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("401 Unauthorized") &&
        err.message.includes("ops msgraph login") &&
        !err.message.includes(secretAt) &&
        !err.message.includes(refreshedSecret) &&
        !err.message.includes("rt-refreshed-2"),
    );
    assert.equal(tokenRefreshes, 1);

    // Re-seed valid token for 403 and 429 checks
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        accessToken: secretAt,
        refreshToken: secretRt,
        expiresAt: now + 3_600_000,
      }),
    ]);

    await assert.rejects(
      () =>
        graph({ path: "/me" }, undefined, {
          env,
          nowMs: () => now,
          fetchImpl: async () =>
            jsonResponse(
              { error: { code: "ErrorAccessDenied", message: `denied ${secretAt}` } },
              403,
            ),
        }),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("403 Forbidden") &&
        err.message.includes("msgraph-setup") &&
        !err.message.includes(secretAt),
    );

    await assert.rejects(
      () =>
        graph({ path: "/me" }, undefined, {
          env,
          nowMs: () => now,
          fetchImpl: async () =>
            jsonResponse(
              { error: { code: "TooManyRequests", message: `slow down ${secretAt}` } },
              429,
              { "Retry-After": "12" },
            ),
        }),
      (err: unknown) =>
        err instanceof ToolError &&
        err.message.includes("429") &&
        err.message.includes("Retry after 12s") &&
        !err.message.includes(secretAt),
    );
  });
});

describe("ops-msgraph tools over fetch(): multi-account, whoami, mail, and chunked attachment upload", () => {
  it("lists connections, switches active connection, and calls whoami without leaking tokens", async () => {
    const home = makeTempDir();
    const now = Date.now();
    const aliceToken = "at-alice-secret";
    const bobToken = "at-bob-secret";

    await withEnvOpsHome(home, async () => {
      seedStore(process.env, [
        makeConnection({
          name: "alice@contoso.com",
          active: true,
          identityName: "alice@contoso.com",
          accessToken: aliceToken,
          refreshToken: "rt-alice",
          expiresAt: now + 3_600_000,
        }),
        makeConnection({
          name: "bob@outlook.com",
          active: false,
          identityName: "bob@outlook.com",
          tenant: "common",
          accessToken: bobToken,
          refreshToken: "rt-bob",
          expiresAt: now + 3_600_000,
        }),
      ]);

      const cfg = loadConfig();
      const readTools = toolsForTier(msgraph, "read", cfg);
      const writeTools = toolsForTier(msgraph, "write", cfg);

      const list = (await callTool(msgraph, readTools, "msgraph_connection_list", {}, cfg)) as {
        name: string;
        active: boolean;
      }[];
      assert.equal(list.length, 2);
      assert.equal(list[0]?.name, "alice@contoso.com");
      assert.equal(list[0]?.active, true);
      assert.equal(JSON.stringify(list).includes(aliceToken), false);
      assert.equal(JSON.stringify(list).includes("rt-bob"), false);

      const switched = (await callTool(
        msgraph,
        writeTools,
        "msgraph_connection_use",
        { name: "bob@outlook.com" },
        cfg,
      )) as { name: string; active: boolean };
      assert.equal(switched.name, "bob@outlook.com");
      assert.equal(switched.active, true);

      const seenAuth: string[] = [];
      await withMockGlobalFetch(
        (_url, init) => {
          const auth = new Headers(init?.headers).get("Authorization") ?? "";
          seenAuth.push(auth);
          const who = auth === `Bearer ${aliceToken}` ? "Alice" : "Bob";
          return new Response(
            JSON.stringify({ displayName: who, mail: `${who.toLowerCase()}@example.com` }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
        async () => {
          const bobWho = (await callTool(msgraph, readTools, "msgraph_whoami", {}, cfg)) as {
            connection: { connectionName: string };
            user: { displayName: string };
          };
          assert.equal(bobWho.connection.connectionName, "bob@outlook.com");
          assert.equal(bobWho.user.displayName, "Bob");

          // Explicit provider.account overrides the active connection.
          const aliceCfg = deepMerge(cfg, {
            providers: { msgraph: { account: "alice@contoso.com" } },
          }) as Config;
          const aliceRead = toolsForTier(msgraph, "read", aliceCfg);
          const aliceWho = (await callTool(msgraph, aliceRead, "msgraph_whoami", {}, aliceCfg)) as {
            connection: { connectionName: string };
            user: { displayName: string };
          };
          assert.equal(aliceWho.connection.connectionName, "alice@contoso.com");
          assert.equal(aliceWho.user.displayName, "Alice");
        },
      );
      assert.deepEqual(seenAuth, [`Bearer ${bobToken}`, `Bearer ${aliceToken}`]);
    });
  });

  it("sends mail with small attachments via /me/sendMail and >3MB attachments via upload session chunks", async () => {
    const home = makeTempDir();
    const attachDir = makeTempDir("ops-msgraph-files-");
    const smallPath = join(attachDir, "note.txt");
    const largePath = join(attachDir, "archive.bin");
    const largeSize = ATTACHMENT_CHUNK_BYTES + 512;
    writeFileSync(smallPath, "hello attachment");
    writeFileSync(largePath, Buffer.alloc(largeSize, 0x2a));

    await withEnvOpsHome(home, async () => {
      seedStore(process.env, [makeConnection({ accessToken: "at-mail-secret" })]);
      const cfg = deepMerge(loadConfig(), {
        providers: { msgraph: { scope: { allowedRoots: [attachDir] } } },
      }) as Config;
      const readTools = toolsForTier(msgraph, "read", cfg);
      const writeTools = toolsForTier(msgraph, "write", cfg);

      const calls: { method: string; url: string; headers: Headers; bodyLen: number }[] = [];

      await withMockGlobalFetch(
        (url, init) => {
          const method = init?.method ?? "GET";
          const headers = new Headers(init?.headers);
          const bodyLen =
            typeof init?.body === "string"
              ? init.body.length
              : init?.body instanceof Uint8Array
                ? init.body.byteLength
                : 0;
          calls.push({ method, url, headers, bodyLen });

          if (method === "GET" && url.includes("/me/mailFolders/inbox/messages")) {
            return new Response(
              JSON.stringify({
                value: [
                  {
                    id: "msg-1",
                    subject: "Status",
                    from: { emailAddress: { name: "Ana", address: "ana@contoso.com" } },
                    bodyPreview: "All green",
                    isRead: false,
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (method === "POST" && url.endsWith("/me/sendMail")) {
            return new Response(null, { status: 202 });
          }
          if (method === "POST" && url.endsWith("/me/messages")) {
            return new Response(JSON.stringify({ id: "draft-99" }), { status: 201 });
          }
          if (
            method === "POST" &&
            url.endsWith("/me/messages/draft-99/attachments/createUploadSession")
          ) {
            return new Response(
              JSON.stringify({
                uploadUrl:
                  "https://outlook.office.com/api/v1.0/Users('u')/Messages('draft-99')/AttachmentSessions('s1')?authtoken=x",
              }),
              { status: 200 },
            );
          }
          if (method === "PUT" && url.startsWith("https://outlook.office.com/")) {
            return new Response(null, { status: 200 });
          }
          if (method === "POST" && url.endsWith("/me/messages/draft-99/send")) {
            return new Response(null, { status: 202 });
          }
          return new Response("unexpected", { status: 404 });
        },
        async () => {
          const listed = (await callTool(
            msgraph,
            readTools,
            "msgraph_mail_list",
            { unreadOnly: true, top: 5 },
            cfg,
          )) as { messages: { id: string; subject: string }[]; more: boolean };
          assert.equal(listed.messages.length, 1);
          assert.equal(listed.messages[0]?.id, "msg-1");
          assert.equal(listed.more, false);

          const simpleRes = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_send",
            {
              to: ["bob@contoso.com"],
              subject: "Small attach",
              body: "See attached",
              attachments: [{ path: smallPath }],
            },
            cfg,
          )) as { sent: boolean; attachments: string[] };
          assert.equal(simpleRes.sent, true);
          assert.deepEqual(simpleRes.attachments, ["note.txt"]);

          const largeRes = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_send",
            {
              to: ["bob@contoso.com"],
              subject: "Large attach",
              body: "Big file",
              attachments: [{ path: largePath }],
            },
            cfg,
          )) as { sent: boolean; attachments: string[] };
          assert.equal(largeRes.sent, true);
          assert.deepEqual(largeRes.attachments, ["archive.bin"]);
        },
      );

      const putCalls = calls.filter((c) => c.method === "PUT");
      assert.equal(putCalls.length, 2);
      assert.equal(
        putCalls[0]?.headers.get("Content-Range"),
        `bytes 0-${ATTACHMENT_CHUNK_BYTES - 1}/${largeSize}`,
      );
      assert.equal(
        putCalls[1]?.headers.get("Content-Range"),
        `bytes ${ATTACHMENT_CHUNK_BYTES}-${largeSize - 1}/${largeSize}`,
      );
      assert.equal(putCalls[0]?.headers.get("Authorization"), null);
      assert.ok(calls.some((c) => c.url.endsWith("/me/messages/draft-99/send")));
    });
  });

  it("supports inline cid: attachments on draft create and attach, and rejects invalid contentId values", async () => {
    const home = makeTempDir();
    const attachDir = makeTempDir("ops-msgraph-inline-");
    const logoPath = join(attachDir, "logo.png");
    const docPath = join(attachDir, "report.pdf");
    const largeInlinePath = join(attachDir, "banner.png");
    const largeInlineSize = ATTACHMENT_CHUNK_BYTES + 128;
    writeFileSync(logoPath, Buffer.from("png-bytes"));
    writeFileSync(docPath, Buffer.from("pdf-bytes"));
    writeFileSync(largeInlinePath, Buffer.alloc(largeInlineSize, 0x55));

    // Direct helper tests: regular, explicit inline, implicit inline via contentId, explicit isInline:false
    const [regularAtt, explicitInlineAtt, implicitInlineAtt, explicitFalseAtt] = fileAttachments([
      { path: docPath },
      { path: logoPath, isInline: true, contentId: "hero_logo@example.com" },
      { path: logoPath, name: "badge.png", contentId: "badge-1.0" },
      { path: logoPath, isInline: false, contentId: "explicit-non-inline" },
    ]);
    assert.ok(regularAtt && explicitInlineAtt && implicitInlineAtt && explicitFalseAtt);
    assert.equal(regularAtt.isInline, undefined);
    assert.equal(regularAtt.contentId, undefined);
    assert.equal(explicitInlineAtt["@odata.type"], "#microsoft.graph.fileAttachment");
    assert.equal(explicitInlineAtt.isInline, true);
    assert.equal(explicitInlineAtt.contentId, "hero_logo@example.com");
    assert.equal(explicitInlineAtt.contentType, "image/png");
    assert.equal(implicitInlineAtt.isInline, true);
    assert.equal(implicitInlineAtt.contentId, "badge-1.0");
    assert.equal(implicitInlineAtt.name, "badge.png");
    assert.equal(explicitFalseAtt.isInline, false);
    assert.equal(explicitFalseAtt.contentId, "explicit-non-inline");

    // Direct simpleFileAttachment also defaults isInline when contentId is provided
    const directInline = simpleFileAttachment({
      path: logoPath,
      name: "logo.png",
      size: 9,
      contentId: "direct-cid",
    });
    assert.equal(directInline.isInline, true);
    assert.equal(directInline.contentId, "direct-cid");

    // Validation of invalid contentId values
    const invalidContentIds = [
      "",
      "<logo@example.com>",
      "bad cid",
      "line\nbreak",
      "ctrl\x00char",
      'quote"cid',
      "a".repeat(129),
    ];
    for (const bad of invalidContentIds) {
      assert.throws(() => validateContentId(bad), ToolError);
      assert.throws(() => resolveMailAttachments([{ path: logoPath, contentId: bad }]), ToolError);
      assert.throws(
        () => simpleFileAttachment({ path: logoPath, name: "logo.png", size: 9, contentId: bad }),
        ToolError,
      );
    }

    // End-to-end tool calls for msgraph_mail_draft_create and msgraph_mail_attach
    await withEnvOpsHome(home, async () => {
      seedStore(process.env, [makeConnection({ accessToken: "at-inline-secret" })]);
      const cfg = deepMerge(loadConfig(), {
        providers: { msgraph: { scope: { allowedRoots: [attachDir] } } },
      }) as Config;
      const writeTools = toolsForTier(msgraph, "write", cfg);

      const draftTool = msgraph.tools.find((t) => t.name === "msgraph_mail_draft_create");
      const attachTool = msgraph.tools.find((t) => t.name === "msgraph_mail_attach");
      assert.ok(draftTool?.summarize && attachTool?.summarize);
      assert.match(
        draftTool.summarize({
          subject: "Newsletter",
          to: ["bob@contoso.com"],
          body: '<img src="cid:hero-logo">',
          bodyType: "html",
          attachments: [
            { path: logoPath, isInline: true, contentId: "hero-logo" },
            { path: docPath },
          ],
        } as never),
        /logo\.png \[inline cid:hero-logo\], report\.pdf/,
      );

      // Schema rejects invalid contentId on both tools before any network call
      await assert.rejects(
        () =>
          callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            {
              body: '<img src="cid:bad">',
              bodyType: "html",
              attachments: [{ path: logoPath, isInline: true, contentId: "<bad@id>" }],
            },
            cfg,
          ),
        /Invalid arguments/,
      );
      await assert.rejects(
        () =>
          callTool(
            msgraph,
            writeTools,
            "msgraph_mail_attach",
            {
              id: "draft-inline-1",
              attachments: [{ path: logoPath, contentId: "has space" }],
            },
            cfg,
          ),
        /Invalid arguments/,
      );

      const postedBodies: { url: string; body: Record<string, unknown> }[] = [];
      await withMockGlobalFetch(
        (url, init) => {
          const method = init?.method ?? "GET";
          if (method === "POST" && typeof init?.body === "string") {
            postedBodies.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
          }
          if (method === "POST" && url.endsWith("/me/messages")) {
            return new Response(
              JSON.stringify({ id: "draft-inline-1", webLink: "https://outlook.office.com/d1" }),
              { status: 201 },
            );
          }
          if (method === "POST" && url.endsWith("/me/messages/draft-inline-1/attachments")) {
            return new Response(JSON.stringify({ id: "att-1" }), { status: 201 });
          }
          if (
            method === "POST" &&
            url.endsWith("/me/messages/draft-inline-1/attachments/createUploadSession")
          ) {
            return new Response(
              JSON.stringify({
                uploadUrl:
                  "https://outlook.office.com/api/v1.0/Users('u')/Messages('draft-inline-1')/AttachmentSessions('s-inline')?authtoken=x",
              }),
              { status: 200 },
            );
          }
          if (method === "PUT" && url.startsWith("https://outlook.office.com/")) {
            return new Response(null, { status: 200 });
          }
          return new Response("unexpected", { status: 404 });
        },
        async () => {
          const draft = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            {
              to: ["bob@contoso.com"],
              subject: "Inline test",
              body: '<p><img src="cid:hero-logo"></p>',
              bodyType: "html",
              attachments: [
                { path: logoPath, isInline: true, contentId: "hero-logo" },
                { path: docPath },
              ],
            },
            cfg,
          )) as { id: string; attachments: string[] };
          assert.equal(draft.id, "draft-inline-1");
          assert.deepEqual(draft.attachments, ["logo.png", "report.pdf"]);

          const attached = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_attach",
            {
              id: "draft-inline-1",
              attachments: [
                { path: logoPath, name: "footer.png", contentId: "footer-icon" },
                { path: largeInlinePath, isInline: true, contentId: "hero-banner" },
              ],
            },
            cfg,
          )) as { id: string; attachments: string[] };
          assert.equal(attached.id, "draft-inline-1");
          assert.deepEqual(attached.attachments, ["footer.png", "banner.png"]);
        },
      );

      const draftReq = postedBodies.find((r) => r.url.endsWith("/me/messages"));
      assert.ok(draftReq);
      const draftAtts = draftReq.body.attachments as Record<string, unknown>[];
      assert.equal(draftAtts.length, 2);
      assert.equal(draftAtts[0]?.["@odata.type"], "#microsoft.graph.fileAttachment");
      assert.equal(draftAtts[0]?.isInline, true);
      assert.equal(draftAtts[0]?.contentId, "hero-logo");
      assert.equal(draftAtts[1]?.name, "report.pdf");
      assert.equal(draftAtts[1]?.isInline, undefined);
      assert.equal(draftAtts[1]?.contentId, undefined);

      const smallAttachReq = postedBodies.find((r) =>
        r.url.endsWith("/me/messages/draft-inline-1/attachments"),
      );
      assert.ok(smallAttachReq);
      assert.equal(smallAttachReq.body["@odata.type"], "#microsoft.graph.fileAttachment");
      assert.equal(smallAttachReq.body.name, "footer.png");
      assert.equal(smallAttachReq.body.isInline, true);
      assert.equal(smallAttachReq.body.contentId, "footer-icon");

      const sessionReq = postedBodies.find((r) =>
        r.url.endsWith("/me/messages/draft-inline-1/attachments/createUploadSession"),
      );
      assert.ok(sessionReq);
      const sessionItem = sessionReq.body.AttachmentItem as Record<string, unknown>;
      assert.equal(sessionItem.attachmentType, "file");
      assert.equal(sessionItem.name, "banner.png");
      assert.equal(sessionItem.isInline, true);
      assert.equal(sessionItem.contentId, "hero-banner");
    });
  });

  it("creates threaded reply and replyAll drafts (replyToId) with recipient scope fencing, patching, and attachments", async () => {
    const home = makeTempDir();
    const attachDir = makeTempDir("ops-msgraph-reply-draft-");
    const chartPath = join(attachDir, "chart.png");
    const largeAttachmentPath = join(attachDir, "evidence.bin");
    writeFileSync(chartPath, Buffer.from("png-chart"));
    writeFileSync(largeAttachmentPath, Buffer.alloc(ATTACHMENT_CHUNK_BYTES + 64, 0x33));

    await withEnvOpsHome(home, async () => {
      seedStore(process.env, [makeConnection({ accessToken: "at-reply-draft-secret" })]);
      const cfg = deepMerge(loadConfig(), {
        providers: {
          msgraph: {
            scope: {
              allowedRoots: [attachDir],
              allowedRecipientDomains: ["contoso.com"],
            },
          },
        },
      }) as Config;
      const writeTools = toolsForTier(msgraph, "write", cfg);

      const draftTool = msgraph.tools.find((t) => t.name === "msgraph_mail_draft_create");
      assert.ok(draftTool?.summarize);
      assert.match(
        draftTool.summarize({
          replyToId: "AAMkOriginalThreadMsg01",
          replyAll: true,
          cc: ["lead@contoso.com"],
          body: "On it",
        } as never),
        /save reply-all draft to message lThreadMsg01, \+cc lead@contoso\.com/,
      );

      // Standalone drafts still require `to` and `subject`, and reject `replyAll` without `replyToId`.
      await assert.rejects(
        () =>
          callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            { subject: "No recipient", body: "Hello" },
            cfg,
          ),
        /standalone drafts require at least one `to` recipient/,
      );
      await assert.rejects(
        () =>
          callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            { to: ["ana@contoso.com"], body: "Hello" },
            cfg,
          ),
        /standalone drafts require a `subject`/,
      );
      await assert.rejects(
        () =>
          callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            { to: ["ana@contoso.com"], subject: "Hi", body: "Hello", replyAll: true },
            cfg,
          ),
        /replyAll requires replyToId/,
      );

      // Extra recipients on a reply draft are fenced before any Graph call.
      await assert.rejects(
        () =>
          callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            {
              replyToId: "msg-inside-cc-outside",
              body: "Adding external cc",
              cc: ["ext@outside.example"],
            },
            cfg,
          ),
        /Scope policy: ext@outside\.example not in providers\.msgraph\.scope\.allowedRecipientDomains/,
      );

      const requests: { method: string; url: string; body?: Record<string, unknown> }[] = [];
      await withMockGlobalFetch(
        (url, init) => {
          const method = init?.method ?? "GET";
          const parsedBody =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : undefined;
          requests.push({
            method,
            url,
            ...(parsedBody !== undefined ? { body: parsedBody } : {}),
          });

          // Scope check GET /me/messages/{id}?$select=from,replyTo,toRecipients,ccRecipients,bccRecipients
          if (method === "GET" && url.includes("/me/messages/msg-outside-sender?")) {
            return new Response(
              JSON.stringify({
                from: { emailAddress: { address: "vendor@external.example" } },
                toRecipients: [{ emailAddress: { address: "alice@contoso.com" } }],
              }),
              { status: 200 },
            );
          }
          if (method === "GET" && url.includes("/me/messages/msg-inside-cc-outside?")) {
            return new Response(
              JSON.stringify({
                from: { emailAddress: { name: "Ana", address: "ana@contoso.com" } },
                toRecipients: [{ emailAddress: { address: "alice@contoso.com" } }],
                ccRecipients: [{ emailAddress: { address: "guest@external.example" } }],
              }),
              { status: 200 },
            );
          }
          if (method === "GET" && url.includes("/me/messages/msg-all-inside%3A1?")) {
            return new Response(
              JSON.stringify({
                from: { emailAddress: { name: "Ana", address: "ana@contoso.com" } },
                toRecipients: [{ emailAddress: { address: "alice@contoso.com" } }],
                ccRecipients: [{ emailAddress: { name: "Team", address: "team@eu.contoso.com" } }],
              }),
              { status: 200 },
            );
          }

          if (method === "POST" && url.endsWith("/me/messages/msg-inside-cc-outside/createReply")) {
            return new Response(
              JSON.stringify({
                id: "reply-draft-simple",
                conversationId: "conv-simple-1",
                webLink: "https://outlook.office.com/mail/drafts/id/reply-draft-simple",
                toRecipients: [{ emailAddress: { name: "Ana", address: "ana@contoso.com" } }],
                body: {
                  contentType: "html",
                  content: "<div>Looks good</div><hr><blockquote>Hi</blockquote>",
                },
              }),
              { status: 201 },
            );
          }

          if (method === "POST" && url.endsWith("/me/messages/msg-all-inside%3A1/createReplyAll")) {
            const comment = String(parsedBody?.comment ?? "");
            return new Response(
              JSON.stringify({
                id: "reply-draft-rich",
                conversationId: "conv-rich-2",
                webLink: "https://outlook.office.com/mail/drafts/id/reply-draft-rich",
                toRecipients: [{ emailAddress: { name: "Ana", address: "ana@contoso.com" } }],
                ccRecipients: [{ emailAddress: { name: "Team", address: "team@eu.contoso.com" } }],
                // Simulate a plain-text parent thread so bodyType:"html" upgrades and preserves quoted history.
                body: {
                  contentType: "text",
                  content: `${comment}\n\n-----Original Message-----\nFrom: Ana <ana@contoso.com>\nCheck a < b`,
                },
              }),
              { status: 201 },
            );
          }

          if (method === "PATCH" && url.endsWith("/me/messages/reply-draft-rich")) {
            return new Response(
              JSON.stringify({
                id: "reply-draft-rich",
                conversationId: "conv-rich-2",
                webLink: "https://outlook.office.com/mail/drafts/id/reply-draft-rich-patched",
              }),
              { status: 200 },
            );
          }
          if (method === "POST" && url.endsWith("/me/messages/reply-draft-rich/attachments")) {
            return new Response(JSON.stringify({ id: "att-inline" }), { status: 201 });
          }
          if (
            method === "POST" &&
            url.endsWith("/me/messages/reply-draft-rich/attachments/createUploadSession")
          ) {
            return new Response(
              JSON.stringify({
                uploadUrl:
                  "https://outlook.office.com/api/v1.0/Users('u')/Messages('reply-draft-rich')/AttachmentSessions('s-reply')?authtoken=x",
              }),
              { status: 200 },
            );
          }
          if (method === "PUT" && url.startsWith("https://outlook.office.com/")) {
            return new Response(null, { status: 200 });
          }
          return new Response("unexpected", { status: 404 });
        },
        async () => {
          // 1. Reply to external sender is blocked by allowedRecipientDomains.
          await assert.rejects(
            () =>
              callTool(
                msgraph,
                writeTools,
                "msgraph_mail_draft_create",
                { replyToId: "msg-outside-sender", body: "Hello" },
                cfg,
              ),
            /Scope policy: vendor@external\.example not in providers\.msgraph\.scope\.allowedRecipientDomains/,
          );

          // 2. ReplyAll when original message has an external CC is blocked, while sender-only reply is allowed!
          await assert.rejects(
            () =>
              callTool(
                msgraph,
                writeTools,
                "msgraph_mail_draft_create",
                { replyToId: "msg-inside-cc-outside", replyAll: true, body: "Hello all" },
                cfg,
              ),
            /Scope policy: guest@external\.example not in providers\.msgraph\.scope\.allowedRecipientDomains/,
          );

          const simpleReply = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            { replyToId: "msg-inside-cc-outside", body: "Looks good" },
            cfg,
          )) as {
            id: string;
            conversationId: string;
            replyToId: string;
            replyAll: boolean;
            webLink: string;
            attachments: string[];
          };
          assert.deepEqual(simpleReply, {
            id: "reply-draft-simple",
            conversationId: "conv-simple-1",
            replyToId: "msg-inside-cc-outside",
            replyAll: false,
            webLink: "https://outlook.office.com/mail/drafts/id/reply-draft-simple",
            attachments: [],
          });

          // 3. Rich replyAll with URL-encoded replyToId, HTML body upgrade preserving quoted history,
          //    deduped extra recipients, subject override, inline cid: attachment, and >3MB upload session.
          const richReply = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_draft_create",
            {
              replyToId: "msg-all-inside:1",
              replyAll: true,
              subject: "Re: Q4 Metrics (Updated)",
              to: ["ANA@contoso.com", "reviewer@contoso.com"],
              cc: ["lead@contoso.com"],
              bcc: ["archive@sub.contoso.com"],
              body: '<p>Updated chart: <img src="cid:q4-chart"></p>',
              bodyType: "html",
              attachments: [
                { path: chartPath, contentId: "q4-chart" },
                { path: largeAttachmentPath },
              ],
            },
            cfg,
          )) as {
            id: string;
            conversationId: string;
            replyToId: string;
            replyAll: boolean;
            webLink: string;
            attachments: string[];
          };
          assert.deepEqual(richReply, {
            id: "reply-draft-rich",
            conversationId: "conv-rich-2",
            replyToId: "msg-all-inside:1",
            replyAll: true,
            webLink: "https://outlook.office.com/mail/drafts/id/reply-draft-rich-patched",
            attachments: ["chart.png", "evidence.bin"],
          });
        },
      );

      // Verify simple reply made zero PATCH or /send calls.
      assert.equal(
        requests.some((r) => r.method === "PATCH" && r.url.endsWith("/reply-draft-simple")),
        false,
      );
      assert.equal(
        requests.some((r) => r.url.endsWith("/send") || r.url.endsWith("/sendMail")),
        false,
      );
      const createReplyReq = requests.find((r) =>
        r.url.endsWith("/me/messages/msg-inside-cc-outside/createReply"),
      );
      assert.deepEqual(createReplyReq?.body, { comment: "Looks good" });

      // Verify rich replyAll PATCH merged recipients without duplicating Ana, set subject, and preserved quoted text.
      const patchReq = requests.find(
        (r) => r.method === "PATCH" && r.url.endsWith("/me/messages/reply-draft-rich"),
      );
      assert.ok(patchReq?.body);
      assert.equal(patchReq.body.subject, "Re: Q4 Metrics (Updated)");
      assert.deepEqual(patchReq.body.toRecipients, [
        { emailAddress: { name: "Ana", address: "ana@contoso.com" } },
        { emailAddress: { address: "reviewer@contoso.com" } },
      ]);
      assert.deepEqual(patchReq.body.ccRecipients, [
        { emailAddress: { name: "Team", address: "team@eu.contoso.com" } },
        { emailAddress: { address: "lead@contoso.com" } },
      ]);
      assert.deepEqual(patchReq.body.bccRecipients, [
        { emailAddress: { address: "archive@sub.contoso.com" } },
      ]);
      const patchedBody = patchReq.body.body as { contentType: string; content: string };
      assert.equal(patchedBody.contentType, "html");
      assert.ok(patchedBody.content.startsWith('<p>Updated chart: <img src="cid:q4-chart"></p>'));
      assert.ok(patchedBody.content.includes("-----Original Message-----"));
      assert.ok(patchedBody.content.includes("Check a &lt; b"));
    });
  });

  it("lists subfolders, inspects inbox messageRules, creates folders, and moves/renames mail folders non-destructively", async () => {
    const home = makeTempDir();
    assert.equal(
      msgraph.tools.some((t) => t.name === "msgraph_mail_folder_delete"),
      false,
    );

    await withEnvOpsHome(home, async () => {
      seedStore(process.env, [
        makeConnection({
          name: "alice@contoso.com",
          active: true,
          accessToken: "at-alice-folders",
        }),
        makeConnection({
          name: "ops@contoso.com",
          active: false,
          accessToken: "at-ops-folders",
        }),
      ]);
      const cfg = loadConfig();
      const readTools = toolsForTier(msgraph, "read", cfg);
      const writeTools = toolsForTier(msgraph, "write", cfg);

      const seen: { method: string; url: string; auth: string; body?: Record<string, unknown> }[] =
        [];

      await withMockGlobalFetch(
        (url, init) => {
          const method = init?.method ?? "GET";
          const auth = new Headers(init?.headers).get("Authorization") ?? "";
          const parsedBody =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : undefined;
          seen.push({
            method,
            url,
            auth,
            ...(parsedBody !== undefined ? { body: parsedBody } : {}),
          });

          if (
            method === "GET" &&
            url.startsWith("https://graph.microsoft.com/v1.0/me/mailFolders?")
          ) {
            return new Response(
              JSON.stringify({
                "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#users/mailFolders",
                value: [
                  {
                    id: "fld-app-dev",
                    displayName: "App Development",
                    parentFolderId: "fld-root",
                    unreadItemCount: 2,
                    totalItemCount: 15,
                    childFolderCount: 1,
                    isHidden: false,
                  },
                  {
                    id: "fld-dependabot",
                    displayName: "GH Dependabot",
                    parentFolderId: "fld-root",
                    unreadItemCount: 4,
                    totalItemCount: 40,
                    childFolderCount: 0,
                    isHidden: false,
                  },
                ],
              }),
              { status: 200 },
            );
          }

          if (
            method === "GET" &&
            url.includes("/me/mailFolders/fld-app-dev/childFolders?") &&
            url.includes("includeHiddenFolders=true")
          ) {
            return new Response(
              JSON.stringify({
                value: [
                  {
                    id: "fld-dependabot-moved",
                    displayName: "Dependabot Alerts",
                    parentFolderId: "fld-app-dev",
                    unreadItemCount: 4,
                    totalItemCount: 40,
                    childFolderCount: 0,
                    isHidden: true,
                  },
                ],
              }),
              { status: 200 },
            );
          }

          if (method === "GET" && url.endsWith("/me/mailFolders/inbox/messageRules")) {
            return new Response(
              JSON.stringify({
                value: [
                  {
                    id: "rule-2",
                    displayName: "Copy CI notifications",
                    sequence: 2,
                    isEnabled: false,
                    hasError: false,
                    isReadOnly: false,
                    conditions: {
                      "@odata.type": "#microsoft.graph.messageRulePredicates",
                      subjectContains: ["[CI]"],
                      bodyContains: [],
                    },
                    exceptions: {
                      "@odata.type": "#microsoft.graph.messageRulePredicates",
                      senderContains: [],
                    },
                    actions: {
                      "@odata.type": "#microsoft.graph.messageRuleActions",
                      copyToFolder: "fld-app-dev",
                      assignCategories: [],
                    },
                  },
                  {
                    id: "rule-1",
                    displayName: "Route Dependabot",
                    sequence: 1,
                    isEnabled: true,
                    hasError: false,
                    isReadOnly: false,
                    conditions: {
                      "@odata.type": "#microsoft.graph.messageRulePredicates",
                      senderContains: ["dependabot[bot]"],
                    },
                    exceptions: {
                      senderContains: ["security-override@contoso.com"],
                    },
                    actions: {
                      "@odata.type": "#microsoft.graph.messageRuleActions",
                      moveToFolder: "fld-dependabot",
                      stopProcessingRules: true,
                    },
                  },
                ],
              }),
              { status: 200 },
            );
          }

          if (method === "POST" && url.endsWith("/me/mailFolders")) {
            return new Response(
              JSON.stringify({
                id: "fld-created-top",
                displayName: parsedBody?.displayName,
                parentFolderId: "fld-root",
                childFolderCount: 0,
                unreadItemCount: 0,
                totalItemCount: 0,
                isHidden: false,
              }),
              { status: 201 },
            );
          }

          if (method === "POST" && url.endsWith("/me/mailFolders/fld-app-dev/childFolders")) {
            return new Response(
              JSON.stringify({
                id: "fld-created-sub",
                displayName: parsedBody?.displayName,
                parentFolderId: "fld-app-dev",
                childFolderCount: 0,
                unreadItemCount: 0,
                totalItemCount: 0,
                isHidden: Boolean(parsedBody?.isHidden),
              }),
              { status: 201 },
            );
          }

          if (method === "POST" && url.endsWith("/me/mailFolders/fld-dependabot/move")) {
            return new Response(
              JSON.stringify({
                id: "fld-dependabot-moved",
                displayName: "GH Dependabot",
                parentFolderId: parsedBody?.destinationId,
                unreadItemCount: 4,
                totalItemCount: 40,
                childFolderCount: 0,
              }),
              { status: 200 },
            );
          }

          if (method === "PATCH" && url.endsWith("/me/mailFolders/fld-dependabot-moved")) {
            return new Response(
              JSON.stringify({
                id: "fld-dependabot-moved",
                displayName: parsedBody?.displayName,
                parentFolderId: "fld-app-dev",
                unreadItemCount: 4,
                totalItemCount: 40,
                childFolderCount: 0,
              }),
              { status: 200 },
            );
          }

          if (method === "PATCH" && url.endsWith("/me/mailFolders/fld-app-dev")) {
            return new Response(
              JSON.stringify({
                id: "fld-app-dev",
                displayName: parsedBody?.displayName,
                parentFolderId: "fld-root",
              }),
              { status: 200 },
            );
          }

          return new Response("unexpected", { status: 404 });
        },
        async () => {
          // 1. Top-level folders vs childFolders with includeHidden and account override.
          const topFolders = (await callTool(
            msgraph,
            readTools,
            "msgraph_mail_folders",
            {},
            cfg,
          )) as { id: string; displayName: string }[];
          assert.equal(topFolders.length, 2);
          assert.equal(topFolders[0]?.id, "fld-app-dev");

          const childFolders = (await callTool(
            msgraph,
            readTools,
            "msgraph_mail_folders",
            {
              parentFolderId: "fld-app-dev",
              includeHidden: true,
              account: "ops@contoso.com",
            },
            cfg,
          )) as { id: string; parentFolderId: string; isHidden: boolean }[];
          assert.equal(childFolders.length, 1);
          assert.equal(childFolders[0]?.id, "fld-dependabot-moved");
          assert.equal(childFolders[0]?.parentFolderId, "fld-app-dev");
          assert.equal(childFolders[0]?.isHidden, true);

          // 2. Inbox messageRules sorted by sequence with cleaned predicates and targetFolderIds.
          const rulesRes = (await callTool(
            msgraph,
            readTools,
            "msgraph_mail_rules_list",
            { account: "ops@contoso.com" },
            cfg,
          )) as {
            folderId: string;
            rules: {
              id: string;
              sequence: number;
              isEnabled: boolean;
              conditions: Record<string, unknown>;
              exceptions?: Record<string, unknown>;
              actions: Record<string, unknown>;
              targetFolderIds?: string[];
            }[];
          };
          assert.equal(rulesRes.folderId, "inbox");
          assert.deepEqual(
            rulesRes.rules.map((r) => r.id),
            ["rule-1", "rule-2"],
          );
          assert.deepEqual(rulesRes.rules[0]?.targetFolderIds, ["fld-dependabot"]);
          assert.deepEqual(rulesRes.rules[0]?.conditions, {
            senderContains: ["dependabot[bot]"],
          });
          assert.deepEqual(rulesRes.rules[0]?.exceptions, {
            senderContains: ["security-override@contoso.com"],
          });
          assert.equal(rulesRes.rules[1]?.exceptions, undefined);
          assert.deepEqual(rulesRes.rules[1]?.targetFolderIds, ["fld-app-dev"]);

          // 3. Create top-level folder and nested hidden subfolder.
          const createdTop = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_folder_create",
            { displayName: "  Engineering  " },
            cfg,
          )) as { id: string; displayName: string };
          assert.equal(createdTop.id, "fld-created-top");
          assert.equal(createdTop.displayName, "Engineering");

          const createdSub = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_folder_create",
            {
              displayName: "CI Alerts",
              parentFolderId: "fld-app-dev",
              isHidden: true,
              account: "ops@contoso.com",
            },
            cfg,
          )) as { id: string; parentFolderId: string; isHidden: boolean };
          assert.equal(createdSub.id, "fld-created-sub");
          assert.equal(createdSub.parentFolderId, "fld-app-dev");
          assert.equal(createdSub.isHidden, true);

          // 4. Move folder under parent + optional rename, and rename-only without moving.
          const movedAndRenamed = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_folder_move",
            {
              folderId: "fld-dependabot",
              destinationId: "fld-app-dev",
              newDisplayName: "Dependabot Alerts",
            },
            cfg,
          )) as { id: string; displayName: string; parentFolderId: string };
          assert.deepEqual(movedAndRenamed, {
            id: "fld-dependabot-moved",
            displayName: "Dependabot Alerts",
            parentFolderId: "fld-app-dev",
            unreadItemCount: 4,
            totalItemCount: 40,
            childFolderCount: 0,
          });

          const renamedOnly = (await callTool(
            msgraph,
            writeTools,
            "msgraph_mail_folder_move",
            {
              folderId: "fld-app-dev",
              newDisplayName: "Application Development",
            },
            cfg,
          )) as { id: string; displayName: string };
          assert.equal(renamedOnly.id, "fld-app-dev");
          assert.equal(renamedOnly.displayName, "Application Development");

          // Validation errors on folder move/create.
          await assert.rejects(
            () =>
              callTool(
                msgraph,
                writeTools,
                "msgraph_mail_folder_move",
                { folderId: "fld-app-dev" },
                cfg,
              ),
            /provide destinationId, newDisplayName, or both/,
          );
          await assert.rejects(
            () =>
              callTool(
                msgraph,
                writeTools,
                "msgraph_mail_folder_move",
                { folderId: "fld-app-dev", destinationId: "fld-app-dev" },
                cfg,
              ),
            /destinationId must differ from folderId/,
          );
          await assert.rejects(
            () =>
              callTool(
                msgraph,
                writeTools,
                "msgraph_mail_folder_move",
                { folderId: "fld-app-dev", newDisplayName: "   " },
                cfg,
              ),
            /newDisplayName must not be blank/,
          );
        },
      );

      // Verify account override routed Bearer token to ops@contoso.com without switching active connection.
      const childCall = seen.find((s) => s.url.includes("/childFolders?"));
      assert.equal(childCall?.auth, "Bearer at-ops-folders");
      const rulesCall = seen.find((s) => s.url.endsWith("/me/mailFolders/inbox/messageRules"));
      assert.equal(rulesCall?.auth, "Bearer at-ops-folders");
      const topCall = seen.find((s) =>
        s.url.startsWith("https://graph.microsoft.com/v1.0/me/mailFolders?"),
      );
      assert.equal(topCall?.auth, "Bearer at-alice-folders");
      assert.equal(topCall?.url.includes("includeHiddenFolders"), false);
    });
  });
});

describe("ops msgraph login and status CLI helpers", () => {
  it("parses login flags and rejects invalid or unknown options", () => {
    assert.deepEqual(parseLoginArgs([]), {
      authType: "browser",
      timeoutMs: 300_000,
      openBrowser: true,
      help: false,
    });
    assert.deepEqual(
      parseLoginArgs([
        "--connectionName",
        "alice@contoso.com",
        "--appId=app-12345678",
        "--tenant",
        "organizations",
        "--authType",
        "deviceCode",
        "--timeoutSec",
        "45",
        "--no-open",
      ]),
      {
        connectionName: "alice@contoso.com",
        appId: "app-12345678",
        tenant: "organizations",
        authType: "deviceCode",
        timeoutMs: 45_000,
        openBrowser: false,
        help: false,
      },
    );
    assert.throws(() => parseLoginArgs(["--authType", "magic"]), CliUsageError);
    assert.throws(() => parseLoginArgs(["--timeoutSec", "0"]), CliUsageError);
    assert.throws(() => parseLoginArgs(["--unknown"]), CliUsageError);
  });

  it("runs runLogin --help, fails cleanly without appId, and completes --no-open PKCE login", async () => {
    const home = makeTempDir();
    const out: string[] = [];
    const err: string[] = [];

    assert.equal(
      await runLogin(["--help"], {
        env: { OPS_HOME: home },
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
      }),
      0,
    );
    assert.match(out.join("\n"), /ops msgraph login/);

    assert.equal(
      await runLogin([], {
        env: { OPS_HOME: home },
        stdout: (l) => out.push(l),
        stderr: (l) => err.push(l),
      }),
      2,
    );
    assert.match(err.join("\n"), /Missing Entra application id/);

    let opened = false;
    const accessToken = makeJwt({ oid: "oid-cli", preferred_username: "cli@contoso.com" });
    const refreshToken = "rt-cli-secret-token";
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const code = await runLogin(["--appId", TEST_APP_ID, "--no-open", "--timeoutSec", "5"], {
      env: { OPS_HOME: home },
      openBrowser: () => {
        opened = true;
      },
      fetchImpl: async () =>
        jsonResponse({
          access_token: accessToken,
          refresh_token: refreshToken,
          expires_in: 3600,
        }),
      stdout: (line) => {
        stdoutLines.push(line);
        const match = line.match(/^OPS_MSGRAPH_AUTH_URL=(.+)$/);
        if (match?.[1]) {
          const authUrl = new URL(match[1]);
          const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
          const state = authUrl.searchParams.get("state") ?? "";
          void fetch(`${redirectUri}/?code=cli-code-1&state=${encodeURIComponent(state)}`);
        }
      },
      stderr: (line) => stderrLines.push(line),
    });

    assert.equal(code, 0);
    assert.equal(opened, false);
    assert.ok(!stdoutLines.join("\n").includes(accessToken));
    assert.ok(!stdoutLines.join("\n").includes(refreshToken));
    assert.ok(!stderrLines.join("\n").includes(accessToken));
    assert.ok(!stderrLines.join("\n").includes(refreshToken));
    assert.equal(readConnectionsStore({ OPS_HOME: home }).connections[0]?.name, "cli@contoso.com");
  });

  it("formats msgraph status reports across unconfigured, ready, expired, and multi-account states", () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = Date.UTC(2026, 11, 7, 12, 0, 0);

    const empty = formatMsgraphStatusReport(env, now);
    assert.equal(empty.json.ready, false);
    assert.equal(empty.json.activeConnection, null);
    assert.match(empty.lines.join("\n"), /status\s+not signed in/);
    assert.match(empty.lines.join("\n"), /ops msgraph login/);

    const atSecret = "at-status-secret-123";
    const rtSecret = "rt-status-secret-456";
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        active: true,
        accessToken: atSecret,
        refreshToken: rtSecret,
        expiresAt: now + 1800_000,
      }),
      makeConnection({
        name: "bob@outlook.com",
        active: false,
        accessToken: "at-bob",
        refreshToken: "rt-bob",
        expiresAt: now + 3600_000,
      }),
    ]);

    const ready = formatMsgraphStatusReport(env, now);
    assert.equal(ready.json.ready, true);
    assert.equal(ready.json.activeConnection, "alice@contoso.com");
    assert.equal(ready.json.hasRefreshToken, true);
    assert.match(ready.lines.join("\n"), /status\s+ready/);
    assert.match(ready.lines.join("\n"), /saved\s+alice@contoso\.com \*, bob@outlook\.com/);
    assert.equal(JSON.stringify(ready).includes(atSecret), false);
    assert.equal(JSON.stringify(ready).includes(rtSecret), false);

    // Expired access token with refresh token still reports ready (silent refresh available).
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        active: true,
        accessToken: atSecret,
        refreshToken: rtSecret,
        expiresAt: now - 120_000,
      }),
    ]);
    const expiredAt = formatMsgraphStatusReport(env, now);
    assert.equal(expiredAt.json.ready, true);
    assert.equal(expiredAt.json.accessTokenExpired, true);
    assert.match(expiredAt.lines.join("\n"), /refresh token stored/);

    // Expired access token with no refresh token is not ready.
    seedStore(env, [
      makeConnection({
        name: "alice@contoso.com",
        active: true,
        accessToken: atSecret,
        refreshToken: "",
        expiresAt: now - 120_000,
      }),
    ]);
    const broken = formatMsgraphStatusReport(env, now);
    assert.equal(broken.json.ready, false);
    assert.match(broken.lines.join("\n"), /needs login/);
    assert.match(broken.lines.join("\n"), /ops msgraph login/);
  });

  it("exposes ops msgraph help and status --json end-to-end via scripts/ops.ts", () => {
    const home = makeTempDir();
    const env: NodeJS.ProcessEnv = { ...process.env, OPS_HOME: home };

    const help = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "ops.ts"), "msgraph", "--help"],
      {
        env,
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(help.status, 0);
    assert.match(help.stdout, /ops msgraph login/);
    assert.match(help.stdout, /ops msgraph status/);

    const emptyStatus = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "ops.ts"), "msgraph", "status", "--json"],
      { env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(emptyStatus.status, 0);
    const parsedEmpty = JSON.parse(emptyStatus.stdout) as {
      ready: boolean;
      activeConnection: null;
    };
    assert.equal(parsedEmpty.ready, false);
    assert.equal(parsedEmpty.activeConnection, null);

    seedStore(env, [
      makeConnection({
        name: "e2e@contoso.com",
        accessToken: "at-e2e-never-printed",
        refreshToken: "rt-e2e-never-printed",
        expiresAt: Date.now() + 3_600_000,
      }),
    ]);

    const readyStatus = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "ops.ts"), "msgraph", "status", "--json"],
      { env, encoding: "utf8", windowsHide: true },
    );
    assert.equal(readyStatus.status, 0);
    assert.equal(readyStatus.stdout.includes("at-e2e-never-printed"), false);
    assert.equal(readyStatus.stdout.includes("rt-e2e-never-printed"), false);
    const parsedReady = JSON.parse(readyStatus.stdout) as {
      ready: boolean;
      activeConnection: string;
      hasRefreshToken: boolean;
    };
    assert.equal(parsedReady.ready, true);
    assert.equal(parsedReady.activeConnection, "e2e@contoso.com");
    assert.equal(parsedReady.hasRefreshToken, true);
  });

  it("updates an existing Outlook draft in place with subject, body, recipients, and attachments", async () => {
    const home = makeTempDir();
    const attachDir = makeTempDir();
    const pdfPath = join(attachDir, "note.pdf");
    writeFileSync(pdfPath, "%PDF-1.4\n%test\n");

    const requests: { method: string; url: string; body?: Record<string, unknown> }[] = [];
    const fetchMock = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      requests.push({ method, url, ...(body ? { body } : {}) });

      if (method === "GET" && url.includes("/me/messages/draft-123")) {
        return new Response(
          JSON.stringify({
            id: "draft-123",
            isDraft: true,
            toRecipients: [{ emailAddress: { address: "old@contoso.com" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "GET" && url.includes("/me/messages/sent-999")) {
        return new Response(
          JSON.stringify({
            id: "sent-999",
            isDraft: false,
            toRecipients: [{ emailAddress: { address: "old@contoso.com" } }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "PATCH" && url.endsWith("/me/messages/draft-123")) {
        return new Response(
          JSON.stringify({
            id: "draft-123",
            subject: "Updated Subject",
            webLink: "https://outlook.office.com/mail/drafts/id/draft-123",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (method === "POST" && url.endsWith("/me/messages/draft-123/attachments")) {
        return new Response(JSON.stringify({ id: "att-1" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { message: `unexpected ${method} ${url}` } }), {
        status: 500,
      });
    }) as typeof fetch;

    await withEnvOpsHome(home, async () => {
      seedStore(process.env, [
        makeConnection({
          name: "alice@contoso.com",
          active: true,
          accessToken: "at-draft-update",
        }),
      ]);
      const cfg = loadConfig({ reload: true });
      cfg.providers.msgraph = {
        ...(cfg.providers.msgraph ?? {}),
        scope: { allowedRecipientDomains: ["contoso.com"], allowedRoots: [attachDir] },
      };

      const prevFetch = globalThis.fetch;
      globalThis.fetch = fetchMock;
      try {
        const writeTools = toolsForTier(msgraph, "write", cfg);
        const updated = (await callTool(
          msgraph,
          writeTools,
          "msgraph_mail_draft_update",
          {
            id: "draft-123",
            to: ["prof@contoso.com"],
            subject: "Updated Subject",
            body: "Updated draft body.",
            attachments: [{ path: pdfPath }],
          },
          cfg,
        )) as { id: string; subject: string; webLink: string; attachments: string[] };

        assert.deepEqual(updated, {
          id: "draft-123",
          subject: "Updated Subject",
          webLink: "https://outlook.office.com/mail/drafts/id/draft-123",
          attachments: ["note.pdf"],
        });

        const patchReq = requests.find(
          (r) => r.method === "PATCH" && r.url.endsWith("/me/messages/draft-123"),
        );
        assert.equal(patchReq?.body?.subject, "Updated Subject");
        assert.deepEqual(patchReq?.body?.toRecipients, [
          { emailAddress: { address: "prof@contoso.com" } },
        ]);

        await assert.rejects(
          () =>
            callTool(msgraph, writeTools, "msgraph_mail_draft_update", { id: "draft-123" }, cfg),
          /at least one field or attachment/,
        );

        await assert.rejects(
          () =>
            callTool(
              msgraph,
              writeTools,
              "msgraph_mail_draft_update",
              { id: "sent-999", subject: "Nope" },
              cfg,
            ),
          /not a draft/i,
        );

        // Deterministic HTML signature injection from ~/.ops/persona/signatures/default.html
        const sigDir = join(home, "persona", "signatures");
        mkdirSync(sigDir, { recursive: true });
        writeFileSync(join(sigDir, "default.html"), "<div><b>Example User</b></div>");
        await callTool(
          msgraph,
          writeTools,
          "msgraph_mail_draft_update",
          { id: "draft-123", body: "Line 1\nLine 2" },
          cfg,
        );
        const sigPatch = requests.at(-1);
        assert.deepEqual(sigPatch?.body?.body, {
          contentType: "html",
          content: "Line 1<br>\nLine 2\n<br><br>\n<div><b>Example User</b></div>",
        });

        await callTool(
          msgraph,
          writeTools,
          "msgraph_mail_draft_update",
          { id: "draft-123", body: "No sig", signature: false },
          cfg,
        );
        const noSigPatch = requests.at(-1);
        assert.deepEqual(noSigPatch?.body?.body, {
          contentType: "text",
          content: "No sig",
        });
      } finally {
        globalThis.fetch = prevFetch;
      }
    });
  });
});
