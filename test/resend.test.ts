import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { deepMerge, loadConfig, providerConfig } from "../packages/core/config.ts";
import { callTool, toolsForTier } from "../packages/core/mcp-server.ts";
import type { Cli, Config, ToolContext } from "../packages/core/types.ts";
import {
  createResendApiKeyBlind,
  createResendDomain,
  getResendDomain,
  listResendApiKeys,
  listResendDomains,
  resendKeyConfirmFor,
  resendStatus,
  resolveResendAuth,
  verifyResendDomain,
} from "../plugins/ops-resend/client.ts";
import resend from "../plugins/ops-resend/provider.ts";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ops-resend-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

describe("ops-resend (RPT-0152 / #383)", () => {
  it("resolves auth from env, ~/.ops/resend.env, or ~/.ops/resend.token and checks status safely", async () => {
    await withTempDir(async (home) => {
      assert.equal(resolveResendAuth({ OPS_HOME: home }).source, "missing");
      const missingStatus = await resendStatus(undefined, { env: { OPS_HOME: home } });
      assert.equal(missingStatus.ready, false);
      assert.equal(missingStatus.source, "missing");

      writeFileSync(join(home, "resend.env"), 'RESEND_API_KEY="re_test_env_secret_123"\n', "utf8");
      const resolved = resolveResendAuth({ OPS_HOME: home });
      assert.equal(resolved.source, "ops-resend-env");
      assert.equal(resolved.token, "re_test_env_secret_123");

      const okStatus = await resendStatus(undefined, {
        env: { OPS_HOME: home },
        fetchImpl: async () =>
          Response.json({
            data: [{ id: "d91cd9bd-1176-4bb3-b8a3-7367007c645a", name: "mail.example.com" }],
          }),
      });
      assert.equal(okStatus.ready, true);
      assert.equal(okStatus.domainCount, 1);
      assert.equal(JSON.stringify(okStatus).includes("re_test_env_secret_123"), false);
    });
  });

  it("lists/gets/creates/verifies sender domains and lists API key metadata without secrets", async () => {
    const env: NodeJS.ProcessEnv = { RESEND_API_KEY: "re_master_secret_999" };
    const seen: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const method = init?.method ?? "GET";
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      seen.push({ method, url: String(url), body: parsedBody });
      if (String(url).endsWith("/domains") && method === "GET") {
        return Response.json({
          data: [
            {
              id: "d91cd9bd-1176-4bb3-b8a3-7367007c645a",
              name: "mail.example.com",
              status: "verified",
              region: "us-east-1",
            },
          ],
        });
      }
      if (String(url).endsWith("/domains") && method === "POST") {
        return Response.json({
          id: "d91cd9bd-1176-4bb3-b8a3-7367007c645a",
          name: "mail.example.com",
          status: "not_started",
          records: [
            {
              record: "DKIM",
              name: "resend._domainkey",
              type: "TXT",
              value: "p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQ",
              ttl: "Auto",
              status: "not_started",
            },
          ],
        });
      }
      if (String(url).includes("/domains/") && String(url).endsWith("/verify")) {
        return Response.json({
          object: "domain",
          id: "d91cd9bd-1176-4bb3-b8a3-7367007c645a",
        });
      }
      if (String(url).includes("/domains/")) {
        return Response.json({
          id: "d91cd9bd-1176-4bb3-b8a3-7367007c645a",
          name: "mail.example.com",
          status: "pending",
          records: [
            {
              record: "SPF",
              name: "send",
              type: "TXT",
              value: "v=spf1 include:amazonses.com ~all",
            },
          ],
        });
      }
      return Response.json({
        data: [
          {
            id: "key_123",
            name: "prod-send",
            created_at: "2026-12-31T00:00:00Z",
            token: "re_should_strip",
          },
        ],
      });
    };

    const list = await listResendDomains(undefined, { env, fetchImpl });
    assert.equal(list.count, 1);

    const created = await createResendDomain(
      { name: "Mail.Example.com.", region: "us-east-1" },
      undefined,
      { env, fetchImpl },
    );
    assert.equal(created.name, "mail.example.com");
    assert.equal(Array.isArray(created.records), true);

    const got = await getResendDomain("d91cd9bd-1176-4bb3-b8a3-7367007c645a", undefined, {
      env,
      fetchImpl,
    });
    assert.equal(got.status, "pending");

    const verified = await verifyResendDomain("d91cd9bd-1176-4bb3-b8a3-7367007c645a", undefined, {
      env,
      fetchImpl,
    });
    assert.equal(verified.verificationTriggered, true);

    const keys = await listResendApiKeys(undefined, { env, fetchImpl });
    assert.equal(keys.count, 1);
    assert.equal(JSON.stringify(keys).includes("re_should_strip"), false);
    assert.equal(seen.length, 5);
  });

  it("blindly mints a domain-scoped Resend API key into .env and Bitwarden without leaking the secret", async () => {
    await withTempDir(async (dir) => {
      const envPath = join(dir, ".env.local");
      writeFileSync(envPath, "EXISTING=keep\n", "utf8");
      const cfg = deepMerge(loadConfig(), {
        providers: { resend: { scope: { allowedRoots: [dir] } } },
      }) as Config;
      const pcfg = providerConfig("resend", cfg);
      const ctx: ToolContext = {
        tier: "write",
        cfg,
        provider: pcfg,
        cli: (async () => "") as Cli,
      };

      const mintedSecret = "re_minted_blind_token_987654321";
      let savedPw = "";
      const res = await createResendApiKeyBlind(
        {
          name: "adana-send",
          permission: "sending_access",
          domainId: "d91cd9bd-1176-4bb3-b8a3-7367007c645a",
          envFile: { path: envPath, envKey: "RESEND_API_KEY" },
          bitwardenSave: { name: "Resend Adana Sending Key" },
          confirm: resendKeyConfirmFor("adana-send"),
        },
        ctx,
        {
          env: { RESEND_API_KEY: "re_master_key_123" },
          fetchImpl: async () => Response.json({ id: "key_minted_1", token: mintedSecret }),
          saveToBitwarden: async (item) => {
            savedPw = item.password;
            return {
              id: "bw_item_1",
              name: item.name,
              folderId: null,
              organizationId: null,
            };
          },
        },
      );

      assert.equal(res.keyId, "key_minted_1");
      assert.equal(savedPw, mintedSecret);
      assert.equal(JSON.stringify(res).includes(mintedSecret), false);
      assert.equal(JSON.stringify(res).includes("re_master_key_123"), false);

      const contents = readFileSync(envPath, "utf8");
      assert.match(contents, /EXISTING=keep/);
      assert.ok(contents.includes(`RESEND_API_KEY=${mintedSecret}`));

      const writeTools = toolsForTier(resend, "write", cfg);
      await assert.rejects(
        () =>
          callTool(
            resend,
            writeTools,
            "resend_api_key_create",
            {
              name: "outside-key",
              permission: "sending_access",
              envFile: { path: join(tmpdir(), ".env.outside") },
              confirm: "resend-key:outside-key",
            },
            cfg,
          ),
        /Scope policy: .*outside providers\.resend\.scope\.allowedRoots/,
      );
    });
  });
});
