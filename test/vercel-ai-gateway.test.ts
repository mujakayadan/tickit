import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { deepMerge, loadConfig, providerConfig } from "../packages/core/config.ts";
import { callTool, toolsForTier } from "../packages/core/mcp-server.ts";
import type { Cli, Config, ToolContext } from "../packages/core/types.ts";
import {
  aiGatewayKeyConfirmFor,
  createAiGatewayKeyBlind,
  runAiGatewayPreflight,
} from "../plugins/ops-vercel/ai-gateway.ts";
import vercel from "../plugins/ops-vercel/provider.ts";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ops-vercel-aigw-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

describe("vercel_ai_gateway_preflight (RPT-0129)", () => {
  it("evaluates Hobby free-tier warnings, partial ZDR provider coverage, routing deny rules, budgets, and recent 403 failures while stripping key material", async () => {
    const cfg = deepMerge(loadConfig(), {
      providers: { vercel: { scope: { teamId: "team_example_123" } } },
    }) as Config;
    const pcfg = providerConfig("vercel", cfg);

    const cli = (async (args: string[]) => {
      const joined = args.join(" ");
      if (joined.includes("api-keys list")) {
        return {
          apiKeys: [
            {
              id: "key_example_1",
              name: "service-prod",
              partialKey: "SECRET6",
              purpose: "ai-gateway",
              projectId: null,
              expiresAt: null,
              activeAt: 1790000000000,
              createdAt: 1780000000000,
              leakedAt: null,
            },
          ],
        };
      }
      if (joined.includes("budgets list")) {
        return {
          budgets: [
            {
              id: "b_1",
              scopeType: "team",
              amount: 50,
              spent: 12.5,
              refreshPeriod: "monthly",
            },
          ],
        };
      }
      if (joined.includes("rules list")) {
        return {
          rules: [
            {
              id: "rule_deny_flash_batch",
              type: "deny",
              enabled: true,
              description: "Block non-ZDR batch variant",
              match: { model: "google/gemini-3.1-flash-lite-batch" },
            },
          ],
        };
      }
      if (joined.includes("models list")) {
        return {
          models: [
            {
              id: "google/gemini-3.1-flash-lite",
              name: "Gemini 3.1 Flash Lite",
              type: "language",
              context_window: 1000000,
              max_tokens: 65000,
              zdr: "some",
              audited_zdr: "some",
              no_training: "all",
              tags: ["reasoning", "tool-use"],
              pricing: { input: "0.00000025", output: "0.0000015" },
            },
            {
              id: "google/gemini-3.1-flash-lite-batch",
              name: "Gemini 3.1 Flash Lite (Batch)",
              type: "language",
              context_window: 1000000,
              max_tokens: 65000,
              zdr: "none",
              audited_zdr: "none",
              no_training: "all",
              tags: ["reasoning"],
              pricing: { input: "0.000000125", output: "0.00000075" },
            },
          ],
        };
      }
      if (joined.includes("models endpoints google/gemini-3.1-flash-lite-batch")) {
        return { id: "google/gemini-3.1-flash-lite-batch", endpoints: [] };
      }
      if (joined.includes("models endpoints google/gemini-3.1-flash-lite")) {
        return {
          id: "google/gemini-3.1-flash-lite",
          endpoints: [
            {
              provider_name: "google",
              has_zdr: false,
              has_audited_zdr: false,
              has_no_training: true,
              uptime_last_1h: 100,
              latency_last_1h: { p50: 650 },
              pricing: { prompt: "0.00000025", completion: "0.0000015" },
            },
            {
              provider_name: "vertex",
              has_zdr: true,
              has_audited_zdr: true,
              has_no_training: true,
              uptime_last_1h: 100,
              latency_last_1h: { p50: 1100 },
              pricing: { prompt: "0.00000025", completion: "0.0000015" },
            },
          ],
        };
      }
      if (joined.includes("requests list")) {
        return {
          requests: [
            {
              timestamp: "2026-12-30T20:41:50.000Z",
              aiModel: "google/gemini-3.1-flash-lite",
              aiProvider: "vertex",
              httpStatus: 403,
              authMethod: "api_key",
              spendAttribution: "team",
              clientSessionId: "sensitive-session-id",
            },
          ],
        };
      }
      throw new Error(`Unexpected CLI args: ${joined}`);
    }) as unknown as Cli;

    const ctx: ToolContext = {
      tier: "read",
      cfg,
      provider: pcfg,
      cli,
    };

    const apiGetMock = async <T>(_c: ToolContext, path: string): Promise<T> => {
      assert.equal(path, "/v2/teams/team_example_123");
      return {
        id: "team_example_123",
        billing: { plan: "hobby", status: "active" },
      } as unknown as T;
    };

    // 1. Model with zdr="some" is eligible with explicit partial-ZDR provider guidance + Hobby & 403 diagnosis.
    const res = await runAiGatewayPreflight(
      { model: "google/gemini-3.1-flash-lite", requireZdr: true },
      ctx,
      apiGetMock,
    );
    assert.equal(res.eligible, true);
    assert.equal(res.team?.isHobbyOrFreeTier, true);
    assert.ok(res.warnings.some((w) => w.includes("customer_verification_required")));
    assert.ok(res.warnings.some((w) => w.includes("partial ZDR coverage")));
    assert.deepEqual((res.model as { zdrProviders: string[] }).zdrProviders, ["vertex"]);
    assert.deepEqual((res.model as { nonZdrProviders: string[] }).nonZdrProviders, ["google"]);
    assert.equal(res.recentErrors?.byStatus["403"], 1);
    assert.ok(res.recentErrors?.diagnosis.some((d) => d.includes("free credits are positive")));
    // Zero partialKey or session identifiers leaked.
    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes("SECRET6"), false);
    assert.equal(serialized.includes("sensitive-session-id"), false);

    // 2. Model with zdr="none" and matching deny rule fails eligibility with blockingReasons.
    const blocked = await runAiGatewayPreflight(
      { model: "google/gemini-3.1-flash-lite-batch", requireZdr: true },
      ctx,
      apiGetMock,
    );
    assert.equal(blocked.eligible, false);
    assert.ok(blocked.blockingReasons.some((r) => r.includes("rule_deny_flash_batch")));
    assert.ok(blocked.blockingReasons.some((r) => r.includes('zdr="none"')));
  });
});

describe("vercel_ai_gateway_key_create blind delivery (RPT-0129)", () => {
  it("pre-validates destinations before minting, delivers blindly to 0o600 .env and Bitwarden, and never returns key bytes", async () => {
    await withTempDir(async (dir) => {
      const envPath = join(dir, ".env.local");
      writeFileSync(envPath, "EXISTING_VAR=keep\n", "utf8");
      const mintedSecret = "vck_minted_gateway_secret_token_abcdef0123456789";

      const cfg = deepMerge(loadConfig(), {
        providers: {
          vercel: {
            scope: { teamId: "team_example_123", allowedRoots: [dir] },
          },
        },
      }) as Config;
      const pcfg = providerConfig("vercel", cfg);

      let createCallCount = 0;
      const cli = (async (args: string[]) => {
        const joined = args.join(" ");
        if (joined.includes("api-keys create")) {
          createCallCount += 1;
          return `${mintedSecret}\n`;
        }
        if (joined.includes("api-keys list")) {
          return {
            apiKeys: [
              {
                id: "key_minted_99",
                name: "backend-prod",
                partialKey: "456789",
                expiresAt: 1800000000000,
              },
            ],
          };
        }
        throw new Error(`Unexpected CLI args: ${joined}`);
      }) as unknown as Cli;

      assert.equal(aiGatewayKeyConfirmFor("backend-prod"), "ai-gateway-key:backend-prod");

      // Missing blind destination fails BEFORE minting a key.
      await assert.rejects(
        () =>
          createAiGatewayKeyBlind(
            {
              name: "backend-prod",
              expiration: "90d",
              confirm: "ai-gateway-key:backend-prod",
            },
            { cli, provider: pcfg },
          ),
        /at least one destination/,
      );
      assert.equal(createCallCount, 0);

      // Locked Bitwarden vault fails BEFORE minting a key.
      await assert.rejects(
        () =>
          createAiGatewayKeyBlind(
            {
              name: "backend-prod",
              expiration: "90d",
              bitwardenSave: { name: "Vercel AI Gateway Prod" },
              confirm: "ai-gateway-key:backend-prod",
            },
            { cli, provider: pcfg },
            { env: { OPS_HOME: join(dir, "locked-ops") } },
          ),
        /Bitwarden vault is locked/,
      );
      assert.equal(createCallCount, 0);

      // Budget sub-options without amount fail BEFORE minting a key.
      await assert.rejects(
        () =>
          createAiGatewayKeyBlind(
            {
              name: "backend-prod",
              expiration: "90d",
              refreshPeriod: "monthly",
              envFile: { path: envPath },
              confirm: "ai-gateway-key:backend-prod",
            },
            { cli, provider: pcfg },
          ),
        /require `amount`/,
      );
      assert.equal(createCallCount, 0);

      // Valid blind delivery writes to .env AND saves to Bitwarden while returning zero key material.
      let capturedBwPassword = "";
      const created = await createAiGatewayKeyBlind(
        {
          name: "backend-prod",
          expiration: "90d",
          amount: 50,
          refreshPeriod: "monthly",
          alertThresholds: [75, 100],
          envFile: { path: envPath, envKey: "AI_GATEWAY_API_KEY" },
          bitwardenSave: { name: "Vercel AI Gateway Prod", username: "team_example_123" },
          confirm: "ai-gateway-key:backend-prod",
        },
        { cli, provider: pcfg },
        {
          env: { OPS_HOME: join(dir, "ops-home"), BW_SESSION: "bw-unlocked-tok" },
          saveToBitwarden: async (item) => {
            capturedBwPassword = item.password;
            return {
              id: "bw-item-uuid-1",
              name: item.name,
              folderId: null,
              organizationId: null,
            };
          },
        },
      );

      assert.equal(createCallCount, 1);
      assert.equal(capturedBwPassword, mintedSecret);
      assert.deepEqual(created, {
        keyId: "key_minted_99",
        name: "backend-prod",
        expiration: "90d",
        expiresAt: 1800000000000,
        amount: 50,
        refreshPeriod: "monthly",
        tokenPass: false,
        zdrExempt: false,
        deliveredTo: {
          envFile: {
            path: envPath,
            envKey: "AI_GATEWAY_API_KEY",
            updatedCount: 0,
            createdCount: 1,
          },
          bitwarden: {
            id: "bw-item-uuid-1",
            name: "Vercel AI Gateway Prod",
            folderId: null,
            organizationId: null,
          },
        },
      });

      const outJson = JSON.stringify(created);
      assert.equal(outJson.includes(mintedSecret), false);
      assert.equal(outJson.includes("456789"), false);

      const envContents = readFileSync(envPath, "utf8");
      assert.match(envContents, /EXISTING_VAR=keep/);
      assert.ok(envContents.includes(`AI_GATEWAY_API_KEY=${mintedSecret}`));

      // Scope policy enforces providers.vercel.scope.allowedRoots via callTool.
      const writeTools = toolsForTier(vercel, "write", cfg);
      await assert.rejects(
        () =>
          callTool(
            vercel,
            writeTools,
            "vercel_ai_gateway_key_create",
            {
              name: "outside-key",
              expiration: "30d",
              envFile: { path: join(tmpdir(), ".env.outside") },
              confirm: "ai-gateway-key:outside-key",
            },
            cfg,
          ),
        /Scope policy: .*outside providers\.vercel\.scope\.allowedRoots/,
      );
    });
  });
});
