import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import type { RpcReply } from "../packages/core/mcp-server.ts";
import { SERVE_TOKEN_ENV, serveHealth, serveToken } from "../packages/core/suite.ts";
import type { Provider } from "../packages/core/types.ts";
import defaultHubBuilder, { buildHubHandlers } from "../scripts/hub.ts";
import { reconcileReadHubAfterInstall } from "../scripts/install.ts";
import { PLUGINS_DIR, providerPlugins, REPO_ROOT } from "../scripts/lib.ts";
import {
  DEFAULT_BACKEND_IDLE_MS,
  DEFAULT_HUB_IDLE_TIMEOUT_MS,
  formatHubUnavailableError,
  hubListenerPid,
  isHubConnectionRefused,
  routerMetricsPath,
  serveCommandArgs,
  stopServer,
} from "../scripts/serve-client.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env[SERVE_TOKEN_ENV];
});

describe("litemcp unified read hub", () => {
  it("exports buildHubHandlers as both named and default export", () => {
    assert.equal(defaultHubBuilder, buildHubHandlers);
  });

  it("mounts all 21 provider read tiers and refuses write/privileged tools", async () => {
    const handlers = await buildHubHandlers({ suiteRoot: REPO_ROOT });
    const pluginNames = providerPlugins();
    assert.equal(pluginNames.length, 21);

    const expectedProviders = await Promise.all(
      pluginNames.map(async (dir) => {
        const mod = (await import(join(PLUGINS_DIR, dir, "provider.ts"))) as {
          default: Provider;
        };
        return mod.default;
      }),
    );

    assert.deepEqual(Object.keys(handlers).sort(), expectedProviders.map((p) => p.id).sort());

    for (const provider of expectedProviders) {
      const handle = handlers[provider.id];
      assert.ok(handle, `missing handler for ${provider.id}`);

      const init = (await handle({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      })) as RpcReply & { result: { serverInfo: { name: string } } };
      assert.equal(init.result.serverInfo.name, `ops-${provider.id}-read`);

      const ping = (await handle({ jsonrpc: "2.0", id: 2, method: "ping" })) as RpcReply;
      assert.ok("result" in ping);

      const list = (await handle({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
      })) as RpcReply & { result: { tools: { name: string }[] } };
      const expectedReads = provider.tools.filter((t) => t.tier === "read").map((t) => t.name);
      assert.deepEqual(list.result.tools.map((t) => t.name).sort(), expectedReads.sort());

      const nonRead = provider.tools.find((t) => t.tier !== "read");
      if (nonRead) {
        const denied = (await handle({
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: nonRead.name, arguments: {} },
        })) as RpcReply & { result: { isError?: boolean } };
        assert.equal(denied.result.isError, true, `${provider.id} should refuse ${nonRead.name}`);
      }

      const note = await handle({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      });
      assert.equal(note, undefined);
    }
  });

  it("parses litemcp /health JSON shape { pid, port, servers, aliases? }", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              pid: 4242,
              port: 47821,
              servers: ["github", "control"],
              aliases: { "ops-control-read": "control", "ops-github-read": "github" },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      ),
    );
    const health = await serveHealth();
    assert.deepEqual(health, {
      pid: 4242,
      port: 47821,
      servers: ["github", "control"],
      aliases: { "ops-control-read": "control", "ops-github-read": "github" },
    });
  });

  it("returns undefined from serveHealth on malformed or failing /health responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })),
    );
    assert.equal(await serveHealth(), undefined);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("down", { status: 503 })),
    );
    assert.equal(await serveHealth(), undefined);
  });

  it("resolves bearer token from env and builds litemcp serve command args", () => {
    process.env[SERVE_TOKEN_ENV] = "  env-secret-token  ";
    assert.equal(serveToken(), "env-secret-token");
    assert.deepEqual(serveCommandArgs("/suite/root", "/ops/serve.token", {}), [
      "serve",
      "--config",
      "/suite/root",
      "--token-env",
      SERVE_TOKEN_ENV,
      "--token-file",
      "/ops/serve.token",
      "--idle-timeout-ms",
      DEFAULT_HUB_IDLE_TIMEOUT_MS,
      "--backend-idle-ms",
      DEFAULT_BACKEND_IDLE_MS,
      "--metrics-file",
      routerMetricsPath(),
    ]);
    assert.deepEqual(
      serveCommandArgs("/suite/root", "/ops/serve.token", {
        OPS_HUB_IDLE_TIMEOUT_MS: "0",
        OPS_BACKEND_IDLE_MS: "0",
        OPS_ROUTER_METRICS_FILE: "0",
      }),
      [
        "serve",
        "--config",
        "/suite/root",
        "--token-env",
        SERVE_TOKEN_ENV,
        "--token-file",
        "/ops/serve.token",
      ],
    );
  });

  it("stops any listener on the hub port even when /health is non-canonical", async () => {
    process.env[SERVE_TOKEN_ENV] = "tok";
    let up = true;
    const calledUrls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        calledUrls.push(url);
        if (url.endsWith("/shutdown")) {
          up = false;
          return new Response("bye", { status: 200 });
        }
        if (up) {
          return new Response(JSON.stringify({ pid: 46236, providers: ["github"] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("ECONNREFUSED");
      }),
    );
    assert.deepEqual(await hubListenerPid(200), { listening: true, pid: 46236 });
    assert.equal(await stopServer(500), true);
    assert.ok(calledUrls.some((u) => u.endsWith("/shutdown")));

    // Never kills a server that explicitly rejects our credentials (keeps test tokens safe).
    const deniedKills: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/shutdown")) return new Response("unauthorized", { status: 401 });
        return new Response(JSON.stringify({ pid: 98764 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );
    assert.equal(
      await stopServer(250, (pid) => {
        deniedKills.push(pid);
      }),
      false,
    );
    assert.deepEqual(deniedKills, []);

    // Falls back to SIGTERM when /shutdown is unsupported (e.g. legacy listener returning 404).
    let staleAlive = true;
    const killed: number[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/shutdown")) return new Response("not found", { status: 404 });
        if (staleAlive) {
          return new Response(JSON.stringify({ pid: 98765 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        throw new Error("ECONNREFUSED");
      }),
    );
    const stopped = await stopServer(250, (pid) => {
      killed.push(pid);
      staleAlive = false;
    });
    assert.equal(stopped, true);
    assert.deepEqual(killed, [98765]);
  });

  it("detects direct, cause, and AggregateError ECONNREFUSED errors and formats recovery hints", () => {
    const direct = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:47821"), {
      code: "ECONNREFUSED",
    });
    const fetchErr = new TypeError("fetch failed", { cause: direct });
    const aggErr = new TypeError("fetch failed", {
      cause: new AggregateError([direct], ""),
    });

    assert.equal(isHubConnectionRefused(direct), true);
    assert.equal(isHubConnectionRefused(fetchErr), true);
    assert.equal(isHubConnectionRefused(aggErr), true);
    assert.equal(isHubConnectionRefused(new Error("HTTP 500")), false);
    assert.equal(isHubConnectionRefused(null), false);

    const msg = formatHubUnavailableError("github/github_whoami");
    assert.match(msg, /ECONNREFUSED/);
    assert.match(msg, /ops serve --background/);
    assert.match(msg, /ops serve --restart/);
    assert.match(msg, /resumed session/i);
  });

  it("keeps healthy read hub alive across ops install and restarts or starts when routes or HTTP harnesses require it (RPT-0138, RPT-0140)", async () => {
    assert.equal(DEFAULT_HUB_IDLE_TIMEOUT_MS, "14400000");
    assert.equal(DEFAULT_BACKEND_IDLE_MS, "900000");

    let stopCalls = 0;
    let ensureCalls = 0;
    const healthy = { pid: 1234, port: 47821, servers: ["control", "github", "persona"] };

    // Case 1: healthy hub with all expected routes stays up with zero stopServer calls.
    const kept = await reconcileReadHubAfterInstall(["antigravity"], {
      probeHealth: async () => healthy,
      probeListener: async () => ({ listening: true, pid: 1234 }),
      stop: async () => {
        stopCalls += 1;
        return true;
      },
      ensure: async () => {
        ensureCalls += 1;
        return healthy;
      },
      installedTargets: ["antigravity", "codex"],
      expectedServers: ["control", "github"],
    });
    assert.equal(kept.action, "kept");
    assert.equal(stopCalls, 0);
    assert.equal(ensureCalls, 0);

    // Case 2: running hub missing a newly enabled provider route restarts cleanly even for `--to antigravity`.
    const restarted = await reconcileReadHubAfterInstall(["antigravity"], {
      probeHealth: async () => ({ pid: 1234, port: 47821, servers: ["control"] }),
      probeListener: async () => ({ listening: true, pid: 1234 }),
      stop: async () => {
        stopCalls += 1;
        return true;
      },
      ensure: async () => {
        ensureCalls += 1;
        return healthy;
      },
      installedTargets: ["antigravity", "codex"],
      expectedServers: ["control", "github"],
    });
    assert.equal(restarted.action, "restarted");
    assert.equal(stopCalls, 1);
    assert.equal(ensureCalls, 1);

    // Case 3: stopped hub starts automatically when an HTTP-hub harness bundle (e.g. codex) is installed.
    const started = await reconcileReadHubAfterInstall(["antigravity"], {
      probeHealth: async () => undefined,
      probeListener: async () => ({ listening: false }),
      stop: async () => true,
      ensure: async () => {
        ensureCalls += 1;
        return healthy;
      },
      installedTargets: ["antigravity", "codex"],
      expectedServers: ["control", "github"],
    });
    assert.equal(started.action, "started");
    assert.equal(ensureCalls, 2);
  });
});
