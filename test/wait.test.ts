import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, it } from "vitest";
import { REPO_ROOT } from "../scripts/lib.ts";
import {
  callHubTool,
  parsePrRef,
  runWaitCommand,
  summarizeChecks,
  waitForDoDeployment,
  waitForHubEvent,
  waitForPrChecks,
  waitForVercelDeployment,
} from "../scripts/wait.ts";

describe("ops wait helpers", () => {
  it("parses valid <owner>/<repo>#<number> refs and rejects malformed ones", () => {
    assert.deepEqual(parsePrRef("acme/app#42"), { repo: "acme/app", number: 42 });
    assert.throws(() => parsePrRef("acme/app"), /Invalid PR reference/);
    assert.throws(() => parsePrRef("acme/app#0"), /Invalid PR reference/);
  });

  it("summarizes pass, fail, pending, and skipping check buckets", () => {
    const counts = summarizeChecks([
      { name: "lint", state: "SUCCESS", bucket: "pass" },
      { name: "test", state: "FAILURE", bucket: "fail" },
      { name: "docs", state: "SKIPPED", bucket: "skipping" },
      { name: "build", state: "IN_PROGRESS", bucket: "pending" },
    ]);
    assert.equal(counts.total, 4);
    assert.equal(counts.pass, 1);
    assert.equal(counts.fail, 1);
    assert.equal(counts.skipping, 1);
    assert.equal(counts.pending, 1);
    assert.equal(counts.failed.length, 1);
  });

  it("exits 0 on passing PR checks, fails fast with exit 1 on failure, and exits 124 on timeout", async () => {
    let call = 0;
    const out: string[] = [];
    const passRes = await waitForPrChecks(
      { repo: "acme/app", number: 7, timeoutSec: 10, intervalSec: 1, json: true },
      {
        token: "",
        sleepMs: async () => undefined,
        stdout: (line) => out.push(line),
        stderr: () => undefined,
        fetchPrChecks: async () => {
          call += 1;
          return call === 1
            ? [{ name: "ci", state: "IN_PROGRESS", bucket: "pending" }]
            : [{ name: "ci", state: "SUCCESS", bucket: "pass" }];
        },
      },
    );
    assert.equal(passRes.exitCode, 0);
    assert.equal(passRes.summary.status, "pass");
    assert.equal(JSON.parse(out.join("\n")).status, "pass");

    const failOut: string[] = [];
    const failRes = await waitForPrChecks(
      { repo: "acme/app", number: 8, timeoutSec: 10, intervalSec: 1, failFast: true },
      {
        token: "",
        sleepMs: async () => undefined,
        stdout: (line) => failOut.push(line),
        stderr: () => undefined,
        fetchPrChecks: async () => [
          { name: "lint", state: "FAILURE", bucket: "fail", link: "https://example.com/1" },
          { name: "build", state: "IN_PROGRESS", bucket: "pending" },
        ],
      },
    );
    assert.equal(failRes.exitCode, 1);
    assert.equal(failRes.summary.status, "fail");
    assert.match(failOut.join("\n"), /FAIL acme\/app#8/);

    let clock = 1_000;
    const timeoutRes = await waitForPrChecks(
      { repo: "acme/app", number: 9, timeoutSec: 2, intervalSec: 1 },
      {
        token: "",
        nowMs: () => clock,
        sleepMs: async (ms) => {
          clock += ms;
        },
        stdout: () => undefined,
        stderr: () => undefined,
        fetchPrChecks: async () => [{ name: "ci", state: "IN_PROGRESS", bucket: "pending" }],
      },
    );
    assert.equal(timeoutRes.exitCode, 124);
    assert.equal(timeoutRes.summary.status, "timeout");
  });

  it("wakes immediately on hub SSE push and publishes terminal event to /events", async () => {
    const published: Array<Record<string, unknown>> = [];
    const sseSockets: Array<import("node:http").ServerResponse> = [];
    let pendingPush = false;
    const flushSsePush = () => {
      if (!pendingPush || sseSockets.length === 0) return;
      pendingPush = false;
      for (const sock of sseSockets) {
        sock.write(
          `id: 1\nevent: github.check_suite\ndata: ${JSON.stringify({ topic: "github.check_suite" })}\n\n`,
        );
      }
    };
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/events/stream") {
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        res.write(": connected\n\n");
        sseSockets.push(res);
        setTimeout(flushSsePush, 10);
        return;
      }
      if (req.method === "POST" && url.pathname === "/events") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          published.push(
            JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          );
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ seq: published.length }));
        });
        return;
      }
      if (req.method === "GET" && url.pathname === "/events/wait") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            matched: true,
            event: { seq: 5, topic: "github.check_suite", payload: { ok: true } },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const hubOrigin = `http://127.0.0.1:${addr.port}`;

    try {
      let checksCall = 0;
      const start = Date.now();
      const prPromise = waitForPrChecks(
        { repo: "acme/app", number: 12, timeoutSec: 15, intervalSec: 10 },
        {
          hubOrigin,
          token: "test-token",
          stdout: () => undefined,
          stderr: () => undefined,
          fetchPrChecks: async () => {
            checksCall += 1;
            if (checksCall === 1) {
              pendingPush = true;
              setTimeout(flushSsePush, 10);
              return [{ name: "ci", state: "IN_PROGRESS", bucket: "pending" }];
            }
            return [{ name: "ci", state: "SUCCESS", bucket: "pass" }];
          },
        },
      );
      const res = await prPromise;
      const elapsedMs = Date.now() - start;
      assert.equal(res.exitCode, 0);
      assert.ok(elapsedMs < 3000, `Expected SSE wake < 3s, got ${elapsedMs}ms`);
      assert.equal(published.length, 1);
      assert.equal(published[0]?.topic, "github.pr.checks.passed");

      const evtOut: string[] = [];
      const evtCode = await waitForHubEvent(
        { topic: "github.check_suite", timeoutSec: 5, json: true },
        { hubOrigin, token: "test-token", stdout: (l) => evtOut.push(l) },
      );
      assert.equal(evtCode, 0);
      assert.equal(JSON.parse(evtOut.join("\n")).seq, 5);
    } finally {
      for (const sock of sseSockets) sock.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles vercel and digitalocean deployment waiters and CLI help", async () => {
    let vCalls = 0;
    const vCode = await waitForVercelDeployment(
      { idOrUrl: "dpl_123", timeoutSec: 10, intervalSec: 1 },
      {
        token: "",
        sleepMs: async () => undefined,
        stdout: () => undefined,
        stderr: () => undefined,
        fetchVercelDeployment: async () => {
          vCalls += 1;
          return { readyState: vCalls === 1 ? "BUILDING" : "READY", url: "app.vercel.app" };
        },
      },
    );
    assert.equal(vCode, 0);

    let doCalls = 0;
    const doCode = await waitForDoDeployment(
      { appId: "app-1", timeoutSec: 10, intervalSec: 1 },
      {
        token: "",
        sleepMs: async () => undefined,
        stdout: () => undefined,
        stderr: () => undefined,
        fetchDoDeployments: async () => {
          doCalls += 1;
          return [{ id: "dep-1", phase: doCalls === 1 ? "DEPLOYING" : "ACTIVE" }];
        },
      },
    );
    assert.equal(doCode, 0);

    const out: string[] = [];
    assert.equal(await runWaitCommand(["--help"], { stdout: (l) => out.push(l) }), 0);
    assert.match(out.join("\n"), /ops github pr-wait/);

    const help = spawnSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "ops.ts"), "wait", "--help"],
      {
        encoding: "utf8",
        windowsHide: true,
      },
    );
    assert.equal(help.status, 0);
    assert.match(help.stdout, /ops wait pr/);
  });

  it("turns ECONNREFUSED from hub clients into actionable ops serve --background recovery hints", async () => {
    const connRefusedFetch: typeof fetch = async () => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:47821"), {
          code: "ECONNREFUSED",
        }),
      });
    };

    await assert.rejects(
      () =>
        callHubTool(
          "models",
          "models_route",
          { task: "routine" },
          {
            token: "tok",
            fetchImpl: connRefusedFetch,
          },
        ),
      /ops serve --background/,
    );

    await assert.rejects(
      () =>
        waitForHubEvent(
          { topic: "github.*", timeoutSec: 5 },
          { token: "tok", fetchImpl: connRefusedFetch },
        ),
      /ops serve --background/,
    );
  });

  it("sends { deployment } (not { idOrUrl }) to vercel_deployment_get in waitForVercelDeployment (RPT-0047)", async () => {
    let seenToolName = "";
    let seenArgs: Record<string, unknown> | undefined;
    const mockFetch: typeof fetch = async (url, init) => {
      const target = String(url);
      if (target.endsWith("/events")) {
        return new Response(JSON.stringify({ seq: 1 }), { status: 201 });
      }
      if (target.includes("/events/stream")) {
        return new Response("", { status: 200 });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      seenToolName = body.params?.name ?? "";
      seenArgs = body.params?.arguments;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              { type: "text", text: JSON.stringify({ readyState: "READY", url: "ok.vercel.app" }) },
            ],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const code = await waitForVercelDeployment(
      { idOrUrl: "dpl_abc123", timeoutSec: 5, intervalSec: 1 },
      {
        token: "test-token",
        fetchImpl: mockFetch,
        sleepMs: async () => undefined,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    assert.equal(code, 0);
    assert.equal(seenToolName, "vercel_deployment_get");
    assert.deepEqual(seenArgs, { deployment: "dpl_abc123" });
  });

  it("holds PASS across passSettleSec so delayed PR checks are caught before returning PASS (RPT-0054)", async () => {
    let clock = 10_000;
    let poll = 0;
    const res = await waitForPrChecks(
      {
        repo: "acme/app",
        number: 54,
        timeoutSec: 60,
        intervalSec: 5,
        passSettleSec: 10,
      },
      {
        token: "",
        nowMs: () => clock,
        sleepMs: async (ms) => {
          clock += ms;
        },
        stdout: () => undefined,
        stderr: () => undefined,
        fetchPrChecks: async () => {
          poll += 1;
          if (poll === 1) {
            return [
              { name: "pr-policy", state: "SUCCESS", bucket: "pass" },
              { name: "vercel", state: "SUCCESS", bucket: "pass" },
            ];
          }
          if (poll === 2) {
            return [
              { name: "pr-policy", state: "SUCCESS", bucket: "pass" },
              { name: "vercel", state: "SUCCESS", bucket: "pass" },
              { name: "ci-build", state: "IN_PROGRESS", bucket: "pending" },
            ];
          }
          return [
            { name: "pr-policy", state: "SUCCESS", bucket: "pass" },
            { name: "vercel", state: "SUCCESS", bucket: "pass" },
            { name: "ci-build", state: "SUCCESS", bucket: "pass" },
          ];
        },
      },
    );
    assert.equal(res.exitCode, 0);
    assert.equal(res.summary.status, "pass");
    assert.equal(res.summary.counts.total, 3);
    assert.ok(poll >= 4);
  });

  it("sends { appId } (not { id }) to digitalocean_app_deployments in waitForDoDeployment (RPT-0060)", async () => {
    let seenToolName = "";
    let seenArgs: Record<string, unknown> = {};
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (body.params?.name) {
        seenToolName = body.params.name;
        seenArgs = body.params.arguments ?? {};
      }
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify([{ id: "dep_123", phase: "ACTIVE" }]),
            },
          ],
        },
      });
    };

    const code = await waitForDoDeployment(
      { appId: "11111111-2222-3333-4444-555555555555", timeoutSec: 5, intervalSec: 1 },
      {
        hubOrigin: "http://127.0.0.1:47821",
        token: "test-token",
        fetchImpl,
        stdout: () => undefined,
        stderr: () => undefined,
      },
    );
    assert.equal(code, 0);
    assert.equal(seenToolName, "digitalocean_app_deployments");
    assert.deepEqual(seenArgs, { appId: "11111111-2222-3333-4444-555555555555" });
  });
});
