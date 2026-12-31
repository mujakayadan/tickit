import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { deepMerge, loadConfig } from "../packages/core/config.ts";
import { callTool, toolsForTier } from "../packages/core/mcp-server.ts";
import type { Config } from "../packages/core/types.ts";
import {
  appSecretConfirmFor,
  doPaginate,
  fetchAppLogsText,
  listAllDroplets,
  normalizeAppLogType,
  parseDoctlToken,
  resolveToken,
  updateAppComponentSecrets,
} from "../plugins/ops-digitalocean/client.ts";
import { ToolError } from "../plugins/ops-digitalocean/lib/core/schema-helpers.ts";
import digitalocean from "../plugins/ops-digitalocean/provider.ts";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ops-do-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

function withMockFetch<T>(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    return handler(url, init);
  }) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = origFetch;
  });
}

describe("parseDoctlToken and resolveToken", () => {
  it("resolves active auth-context or falls back to top-level access-token", () => {
    const multiCtx = `
access-token: dop_v1_top_fake
context: gpu-team
auth-contexts:
  default: "dop_v1_default_fake"
  gpu-team: 'dop_v1_gpu_fake'
`;
    assert.equal(parseDoctlToken(multiCtx), "dop_v1_gpu_fake");

    const topOnly = `
context: default
access-token: dop_v1_single_fake
`;
    assert.equal(parseDoctlToken(topOnly), "dop_v1_single_fake");
    assert.equal(parseDoctlToken("context: default\naccess-token: null\n"), null);
  });

  it("prefers env vars, then digitalocean.token, then doctl config.yaml", async () => {
    await withTempDir((dir) => {
      const cfgPath = join(dir, "config.yaml");
      writeFileSync(cfgPath, "access-token: dop_v1_yaml_fake\n", "utf8");

      assert.equal(
        resolveToken(undefined, {
          OPS_HOME: dir,
          DIGITALOCEAN_ACCESS_TOKEN: "dop_v1_env_fake",
          DOCTL_CONFIG: cfgPath,
        }),
        "dop_v1_env_fake",
      );

      const tokFile = join(dir, "digitalocean.token");
      writeFileSync(tokFile, "dop_v1_file_fake\n", "utf8");
      assert.equal(
        resolveToken(undefined, { OPS_HOME: dir, DOCTL_CONFIG: cfgPath }),
        "dop_v1_file_fake",
      );

      assert.equal(
        resolveToken(undefined, { OPS_HOME: join(dir, "empty"), DOCTL_CONFIG: cfgPath }),
        "dop_v1_yaml_fake",
      );

      assert.throws(
        () =>
          resolveToken(undefined, {
            OPS_HOME: join(dir, "empty"),
            DOCTL_CONFIG: join(dir, "x.yaml"),
          }),
        ToolError,
      );
    });
  });
});

describe("ops-digitalocean REST client", () => {
  it("paginates same-origin pages and ignores off-origin next links", async () => {
    const seenUrls: string[] = [];
    await withTempDir(async (dir) => {
      const env = { OPS_HOME: dir, DIGITALOCEAN_ACCESS_TOKEN: "dop_v1_secret_token" };
      await withMockFetch(
        (url) => {
          seenUrls.push(url);
          if (url === "https://api.digitalocean.com/v2/sizes?per_page=1") {
            return new Response(
              JSON.stringify({
                sizes: [{ slug: "s-1vcpu-1gb" }],
                links: {
                  pages: { next: "https://api.digitalocean.com/v2/sizes?page=2&per_page=1" },
                },
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              sizes: [{ slug: "gpu-l40sx1-48gb" }],
              links: { pages: { next: "https://evil.example/v2/sizes?page=3" } },
            }),
            { status: 200 },
          );
        },
        async () => {
          const items = await doPaginate<{ slug: string }>(
            "/v2/sizes?per_page=1",
            "sizes",
            undefined,
            env,
          );
          assert.deepEqual(
            items.map((x) => x.slug),
            ["s-1vcpu-1gb", "gpu-l40sx1-48gb"],
          );
          assert.equal(seenUrls.length, 2);
        },
      );
    });
  });

  it("queries both standard and GPU droplets when listing all droplets", async () => {
    const urls: string[] = [];
    await withTempDir(async (dir) => {
      const env = { OPS_HOME: dir, DIGITALOCEAN_ACCESS_TOKEN: "dop_v1_secret_token" };
      await withMockFetch(
        (url) => {
          urls.push(url);
          if (url.includes("type=gpus")) {
            return new Response(
              JSON.stringify({
                droplets: [
                  {
                    id: 202,
                    name: "genoformer-l40s",
                    status: "active",
                    region: { slug: "nyc2" },
                    size: { slug: "gpu-l40sx1-48gb", gpu_info: { count: 1 } },
                    networks: { v4: [{ type: "public", ip_address: "198.51.100.2" }] },
                    tags: ["gpu"],
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              droplets: [
                {
                  id: 101,
                  name: "web-1",
                  status: "active",
                  region: { slug: "sfo3" },
                  size_slug: "s-2vcpu-4gb",
                  networks: { v4: [{ type: "public", ip_address: "198.51.100.1" }] },
                  tags: [],
                },
              ],
            }),
            { status: 200 },
          );
        },
        async () => {
          const all = await listAllDroplets({ type: "all", tag: "ml" }, undefined, env);
          assert.equal(all.length, 2);
          assert.equal(all[0]?.id, 101);
          assert.equal(all[1]?.id, 202);
          assert.equal(all[1]?.publicIp, "198.51.100.2");
          assert.ok(urls.some((u) => u.includes("type=gpus") && u.includes("tag_name=ml")));
        },
      );
    });
  });

  it("downloads app logs without forwarding Bearer auth and tails lines cleanly", async () => {
    const authHeaders: (string | null)[] = [];
    await withTempDir(async (dir) => {
      const env = { OPS_HOME: dir, DIGITALOCEAN_ACCESS_TOKEN: "dop_v1_secret_token" };
      await withMockFetch(
        (url, init) => {
          const headers = new Headers(init?.headers);
          authHeaders.push(headers.get("Authorization"));
          if (url.startsWith("https://api.digitalocean.com/v2/apps/")) {
            return new Response(
              JSON.stringify({ url: "https://logs.example.com/archive.txt?sig=1" }),
              { status: 200 },
            );
          }
          return new Response("line-1\nline-2\nline-3\nline-4\n", { status: 200 });
        },
        async () => {
          const tail = await fetchAppLogsText(
            "3c7ee72f-a17a-4084-9007-24901071ac3f",
            { type: "run", tail: 2 },
            undefined,
            env,
          );
          assert.equal(tail, "line-3\nline-4");
          assert.equal(authHeaders[0], "Bearer dop_v1_secret_token");
          assert.equal(authHeaders[1], null);
        },
      );
    });
  });

  it("accepts case-insensitive App Platform log types (including RUN and RUN_RESTARTED) and documents allowed values (RPT-0135)", async () => {
    assert.equal(normalizeAppLogType("RUN"), "run");
    assert.equal(normalizeAppLogType("build"), "build");
    assert.equal(normalizeAppLogType("DEPLOY"), "deploy");
    assert.equal(normalizeAppLogType("RUN_RESTARTED"), "run_restarted");
    assert.throws(() => normalizeAppLogType("UNKNOWN"), /Allowed values/);

    const logsTool = digitalocean.tools.find((t) => t.name === "digitalocean_app_logs");
    assert.ok(logsTool);
    const typeProp = (logsTool.input?.properties as Record<string, { description?: string }>)?.type;
    const tailProp = (logsTool.input?.properties as Record<string, { description?: string }>)?.tail;
    assert.match(
      typeProp?.description ?? "",
      /Allowed values: 'build', 'deploy', 'run', 'run_restarted'/,
    );
    assert.match(typeProp?.description ?? "", /'RUN'/);
    assert.match(logsTool.description, /tail: 1\.\.5000 lines, default 200/);
    assert.match(tailProp?.description ?? "", /1\.\.5000, default 200/);

    await withTempDir(async (dir) => {
      const origTok = process.env.DIGITALOCEAN_ACCESS_TOKEN;
      const origOpsHome = process.env.OPS_HOME;
      process.env.DIGITALOCEAN_ACCESS_TOKEN = "dop_v1_test_logs_token";
      process.env.OPS_HOME = dir;
      const requestedUrls: string[] = [];
      try {
        await withMockFetch(
          (url) => {
            requestedUrls.push(url);
            if (url.startsWith("https://api.digitalocean.com/v2/apps/")) {
              return new Response(
                JSON.stringify({ url: "https://logs.example.com/run.txt?sig=ok" }),
                { status: 200 },
              );
            }
            return new Response("booting\nready\n", { status: 200 });
          },
          async () => {
            const cfg = loadConfig();
            const readTools = toolsForTier(digitalocean, "read", cfg);
            const res = await callTool(
              digitalocean,
              readTools,
              "digitalocean_app_logs",
              {
                appId: "11111111-2222-3333-4444-555555555555",
                type: "RUN",
                tail: 3000,
              },
              cfg,
            );
            assert.equal(res, "booting\nready");
            assert.ok(requestedUrls[0]?.includes("type=RUN"));
          },
        );

        // Oversized multi-thousand-line archive trims oldest lines first so newest lines stay intact <= 55,000 chars.
        const hugeArchive = Array.from(
          { length: 3000 },
          (_, idx) => `2026-12-31T04:35:00Z line-${idx} ${"x".repeat(30)}`,
        ).join("\n");
        await withMockFetch(
          (url) => {
            if (url.startsWith("https://api.digitalocean.com/v2/apps/")) {
              return new Response(
                JSON.stringify({ url: "https://logs.example.com/huge.txt?sig=ok" }),
                { status: 200 },
              );
            }
            return new Response(hugeArchive, { status: 200 });
          },
          async () => {
            const out = await fetchAppLogsText("11111111-2222-3333-4444-555555555555", {
              type: "run",
              tail: 3000,
            });
            assert.ok(out.length <= 55_000);
            assert.match(out, /^\[truncated \d+ earlier line\(s\)/);
            assert.ok(out.endsWith(`2026-12-31T04:35:00Z line-2999 ${"x".repeat(30)}`));
          },
        );
      } finally {
        if (origTok === undefined) delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        else process.env.DIGITALOCEAN_ACCESS_TOKEN = origTok;
        if (origOpsHome === undefined) delete process.env.OPS_HOME;
        else process.env.OPS_HOME = origOpsHome;
      }
    });
  });
});

describe("ops-digitalocean GPU and Droplet tools", () => {
  it("lists GPU sizes, filters regions by size, and creates/destroys droplets with protectedTags guard", async () => {
    await withTempDir(async (dir) => {
      const origTok = process.env.DIGITALOCEAN_ACCESS_TOKEN;
      const origOpsHome = process.env.OPS_HOME;
      process.env.DIGITALOCEAN_ACCESS_TOKEN = "dop_v1_provider_test";
      process.env.OPS_HOME = dir;
      const calls: { method: string; url: string; body?: string }[] = [];

      try {
        await withMockFetch(
          (url, init) => {
            const method = init?.method ?? "GET";
            const entry: { method: string; url: string; body?: string } = { method, url };
            if (typeof init?.body === "string") entry.body = init.body;
            calls.push(entry);

            if (url.includes("/v2/sizes")) {
              return new Response(
                JSON.stringify({
                  sizes: [
                    {
                      slug: "gpu-h100x1-80gb",
                      available: true,
                      regions: ["nyc2", "ams3"],
                      vcpus: 20,
                      memory: 245760,
                      disk: 720,
                      price_hourly: 4.41,
                      gpu_info: { count: 1, model: "nvidia_h100" },
                    },
                    {
                      slug: "gpu-l40sx1-48gb",
                      available: false,
                      regions: [],
                    },
                  ],
                }),
                { status: 200 },
              );
            }
            if (url.includes("/v2/regions")) {
              return new Response(
                JSON.stringify({
                  regions: [
                    {
                      slug: "nyc2",
                      name: "New York 2",
                      available: true,
                      features: ["gpu"],
                      sizes: ["gpu-h100x1-80gb"],
                    },
                    {
                      slug: "sfo3",
                      name: "San Francisco 3",
                      available: true,
                      features: [],
                      sizes: ["s-2vcpu-4gb"],
                    },
                  ],
                }),
                { status: 200 },
              );
            }
            if (method === "POST" && url === "https://api.digitalocean.com/v2/droplets") {
              return new Response(
                JSON.stringify({
                  droplet: {
                    id: 9991,
                    name: "genoformer-h100",
                    status: "new",
                    region: { slug: "nyc2" },
                    size_slug: "gpu-h100x1-80gb",
                    tags: ["ephemeral"],
                  },
                }),
                { status: 202 },
              );
            }
            if (method === "GET" && url === "https://api.digitalocean.com/v2/droplets/555") {
              return new Response(JSON.stringify({ droplet: { id: 555, tags: ["production"] } }), {
                status: 200,
              });
            }
            if (method === "GET" && url === "https://api.digitalocean.com/v2/droplets/9991") {
              return new Response(JSON.stringify({ droplet: { id: 9991, tags: ["ephemeral"] } }), {
                status: 200,
              });
            }
            if (method === "DELETE" && url === "https://api.digitalocean.com/v2/droplets/9991") {
              return new Response(null, { status: 204 });
            }
            return new Response(JSON.stringify({ message: `unexpected ${method} ${url}` }), {
              status: 404,
            });
          },
          async () => {
            const cfg = deepMerge(loadConfig(), {
              providers: {
                digitalocean: {
                  allowPrivileged: true,
                  scope: { protectedTags: ["production"] },
                },
              },
            }) as Config;
            const readTools = toolsForTier(digitalocean, "read", cfg);
            const writeTools = toolsForTier(digitalocean, "write", cfg);

            const sizes = (await callTool(
              digitalocean,
              readTools,
              "digitalocean_size_list",
              { gpusOnly: true },
              cfg,
            )) as { slug: string; priceHourly: number }[];
            assert.equal(sizes.length, 1);
            assert.equal(sizes[0]?.slug, "gpu-h100x1-80gb");
            assert.equal(sizes[0]?.priceHourly, 4.41);

            const regions = (await callTool(
              digitalocean,
              readTools,
              "digitalocean_region_list",
              { size: "gpu-h100x1-80gb" },
              cfg,
            )) as { slug: string }[];
            assert.deepEqual(
              regions.map((r) => r.slug),
              ["nyc2"],
            );

            const created = (await callTool(
              digitalocean,
              writeTools,
              "digitalocean_droplet_create",
              {
                name: "genoformer-h100",
                region: "nyc2",
                size: "gpu-h100x1-80gb",
                image: "ubuntu-24-04-x64",
                sshKeys: ["12345"],
                tags: ["ephemeral"],
              },
              cfg,
            )) as { droplet: { id: number; size: string } };
            assert.equal(created.droplet.id, 9991);
            assert.equal(created.droplet.size, "gpu-h100x1-80gb");

            await assert.rejects(
              () =>
                callTool(
                  digitalocean,
                  writeTools,
                  "digitalocean_droplet_delete",
                  { id: "555", confirm: "destroy:555" },
                  cfg,
                ),
              /protectedTags/,
            );
            assert.ok(!calls.some((c) => c.method === "DELETE" && c.url.endsWith("/555")));

            const deleted = (await callTool(
              digitalocean,
              writeTools,
              "digitalocean_droplet_delete",
              { id: "9991", confirm: "destroy:9991" },
              cfg,
            )) as { deleted: boolean; id: string };
            assert.deepEqual(deleted, { deleted: true, id: "9991" });
          },
        );
      } finally {
        if (origTok === undefined) delete process.env.DIGITALOCEAN_ACCESS_TOKEN;
        else process.env.DIGITALOCEAN_ACCESS_TOKEN = origTok;
        if (origOpsHome === undefined) delete process.env.OPS_HOME;
        else process.env.OPS_HOME = origOpsHome;
      }
    });
  });
});

describe("digitalocean_app_secret_set blind App Platform secret injection (RPT-0130)", () => {
  it("merges Bitwarden and .env secrets into component RUN_TIME SECRET envs, preserves existing EV[1:...] entries, and never leaks secret values", async () => {
    await withTempDir(async (dir) => {
      const appId = "00000000-1111-2222-3333-444444444444";
      const envFilePath = join(dir, ".env.production");
      const rawGatewaySecret = "vck_super_secret_gateway_key_9988776655";
      const rawDbSecret = "postgres://app:ultra_secret_db_pw_112233@db.example.com:5432/prod";
      writeFileSync(
        envFilePath,
        `# production secrets\nAI_GATEWAY_API_KEY="${rawGatewaySecret}"\nPUBLIC_NAME=acme\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      writeFileSync(join(dir, "bitwarden.session"), "bw-live-session-tok\n", {
        encoding: "utf8",
        mode: 0o600,
      });

      const env = {
        OPS_HOME: join(dir, "ops-home"),
        BW_SESSION: "bw-live-session-tok",
        DIGITALOCEAN_ACCESS_TOKEN: "dop_v1_fake_do_token",
      };

      assert.equal(appSecretConfirmFor(appId, "api"), `secret:${appId}:api`);

      // Confirmation mismatch & ambiguous target fail before any network call.
      await assert.rejects(
        () =>
          updateAppComponentSecrets(
            {
              appId,
              component: "api",
              scope: "RUN_TIME",
              envFile: { path: envFilePath, keys: ["AI_GATEWAY_API_KEY"] },
              confirm: "wrong",
            },
            undefined,
            { env, allowedRoots: [dir] },
          ),
        /Confirmation mismatch/,
      );

      await assert.rejects(
        () =>
          updateAppComponentSecrets(
            {
              appId,
              component: "api",
              appLevel: true,
              scope: "RUN_TIME",
              envFile: { path: envFilePath, keys: ["AI_GATEWAY_API_KEY"] },
              confirm: `secret:${appId}:app`,
            },
            undefined,
            { env, allowedRoots: [dir] },
          ),
        /not both/,
      );

      // Rejects .env path outside allowedRoots.
      await assert.rejects(
        () =>
          updateAppComponentSecrets(
            {
              appId,
              component: "api",
              scope: "RUN_TIME",
              envFile: { path: envFilePath, keys: ["AI_GATEWAY_API_KEY"] },
              confirm: `secret:${appId}:api`,
            },
            undefined,
            { env, allowedRoots: [join(dir, "other-root")] },
          ),
        /outside providers\.digitalocean\.scope\.allowedRoots/,
      );

      let capturedPutBody: Record<string, unknown> | undefined;
      await withMockFetch(
        (url, init) => {
          const method = init?.method ?? "GET";
          if (method === "GET" && url === `https://api.digitalocean.com/v2/apps/${appId}`) {
            return new Response(
              JSON.stringify({
                app: {
                  id: appId,
                  spec: {
                    name: "acme-backend",
                    region: "nyc",
                    services: [
                      {
                        name: "api",
                        envs: [
                          {
                            key: "EXISTING_JWT_SECRET",
                            scope: "RUN_TIME",
                            type: "SECRET",
                            value: "EV[1:keep_me_intact_ciphertext==]",
                          },
                          {
                            key: "DATABASE_URL",
                            scope: "RUN_AND_BUILD_TIME",
                            type: "SECRET",
                            value: "EV[1:old_db_ciphertext==]",
                          },
                          {
                            key: "LOG_LEVEL",
                            scope: "RUN_TIME",
                            type: "GENERAL",
                            value: "info",
                          },
                        ],
                      },
                    ],
                  },
                },
              }),
              { status: 200 },
            );
          }
          if (method === "PUT" && url === `https://api.digitalocean.com/v2/apps/${appId}`) {
            capturedPutBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
            const spec = capturedPutBody.spec as {
              name: string;
              services: Array<{ name: string; envs: Array<Record<string, string>> }>;
            };
            const encryptedServices = spec.services.map((svc) => ({
              ...svc,
              envs: svc.envs.map((e) =>
                e.type === "SECRET" && !String(e.value).startsWith("EV[")
                  ? { ...e, value: `EV[1:encrypted_${e.key}==]` }
                  : e,
              ),
            }));
            return new Response(
              JSON.stringify({
                app: {
                  id: appId,
                  pending_deployment: { id: "dep-uuid-1234" },
                  spec: {
                    ...spec,
                    services: encryptedServices,
                  },
                },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ message: "unexpected" }), { status: 404 });
        },
        async () => {
          const result = await updateAppComponentSecrets(
            {
              appId,
              component: "api",
              scope: "RUN_TIME",
              envFile: { path: envFilePath, keys: ["AI_GATEWAY_API_KEY"] },
              bitwardenMappings: [
                {
                  envKey: "DATABASE_URL",
                  itemId: "11111111-2222-3333-4444-555555555555",
                  field: "custom:DATABASE_URL",
                },
              ],
              confirm: `secret:${appId}:api`,
            },
            undefined,
            {
              env,
              allowedRoots: [dir],
              fetchItem: async (itemId) => ({
                id: itemId,
                fields: [{ name: "DATABASE_URL", value: rawDbSecret }],
              }),
            },
          );

          assert.deepEqual(result, {
            appId,
            appName: "acme-backend",
            target: "services:api",
            scope: "RUN_TIME",
            keysUpdated: ["AI_GATEWAY_API_KEY", "DATABASE_URL"],
            createdKeys: ["AI_GATEWAY_API_KEY"],
            replacedKeys: ["DATABASE_URL"],
            encryptedVerified: true,
            deploymentId: "dep-uuid-1234",
            watchCommand: `ops do deploy-wait ${appId}`,
          });

          // Result never contains raw secret values, EV[...] ciphertexts, or secret lengths.
          const serializedResult = JSON.stringify(result);
          assert.equal(serializedResult.includes(rawGatewaySecret), false);
          assert.equal(serializedResult.includes(rawDbSecret), false);
          assert.equal(serializedResult.includes("EV["), false);

          // Outbound PUT preserved EXISTING_JWT_SECRET's EV[1:...] and LOG_LEVEL while injecting new SECRET values.
          const sentSpec = capturedPutBody?.spec as {
            services: Array<{ envs: Array<Record<string, string>> }>;
          };
          const sentEnvs = sentSpec.services[0]?.envs ?? [];
          assert.deepEqual(
            sentEnvs.find((e) => e.key === "EXISTING_JWT_SECRET"),
            {
              key: "EXISTING_JWT_SECRET",
              scope: "RUN_TIME",
              type: "SECRET",
              value: "EV[1:keep_me_intact_ciphertext==]",
            },
          );
          assert.deepEqual(
            sentEnvs.find((e) => e.key === "AI_GATEWAY_API_KEY"),
            {
              key: "AI_GATEWAY_API_KEY",
              scope: "RUN_TIME",
              type: "SECRET",
              value: rawGatewaySecret,
            },
          );
          assert.deepEqual(
            sentEnvs.find((e) => e.key === "DATABASE_URL"),
            {
              key: "DATABASE_URL",
              scope: "RUN_TIME",
              type: "SECRET",
              value: rawDbSecret,
            },
          );
        },
      );

      // Masks secret material if DigitalOcean API echoes any payload fragment on error.
      await withMockFetch(
        () =>
          new Response(
            JSON.stringify({
              id: "bad_request",
              message: `invalid spec value ${rawGatewaySecret}`,
            }),
            { status: 400 },
          ),
        async () => {
          await assert.rejects(
            () =>
              updateAppComponentSecrets(
                {
                  appId,
                  component: "api",
                  scope: "RUN_TIME",
                  envFile: { path: envFilePath, keys: ["AI_GATEWAY_API_KEY"] },
                  confirm: `secret:${appId}:api`,
                },
                undefined,
                { env, allowedRoots: [dir] },
              ),
            (err: Error) => {
              assert.equal(err.message.includes(rawGatewaySecret), false);
              assert.ok(err.message.includes("[REDACTED]"));
              return true;
            },
          );
        },
      );
    });
  });
});
