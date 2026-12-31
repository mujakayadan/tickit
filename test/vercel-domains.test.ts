import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { loadConfig, providerConfig } from "../packages/core/config.ts";
import { evaluateShell } from "../packages/core/policy.ts";
import type { Cli, CliOptions, ToolContext } from "../packages/core/types.ts";
import {
  addDomain,
  assertValidDomainName,
  buyDomain,
  checkDomainAvailability,
  createDnsRecord,
  deleteDnsRecord,
  domainBuyConfirmFor,
  listDnsRecords,
  normalizeDnsRecordName,
  updateDnsRecord,
  verifyDomain,
} from "../plugins/ops-vercel/domains.ts";
import vercel from "../plugins/ops-vercel/provider.ts";

interface RecordedCliCall {
  args: string[];
  options: CliOptions | undefined;
}

function makeFakeContext(
  handler: (args: string[], options?: CliOptions) => unknown | Promise<unknown>,
  teamId = "team_demo_123",
): { ctx: ToolContext; calls: RecordedCliCall[] } {
  const cfg = loadConfig();
  const pcfg = providerConfig("vercel", cfg);
  pcfg.scope.teamId = teamId;
  const calls: RecordedCliCall[] = [];
  const cli = (async (args: string[], options?: CliOptions) => {
    calls.push({ args, options });
    return await handler(args, options);
  }) as Cli;
  return {
    ctx: {
      tier: "write",
      cfg,
      provider: pcfg,
      cli,
    },
    calls,
  };
}

describe("vercel_domain_availability (RPT-0151)", () => {
  it("normalizes, deduplicates, preserves input order, and quotes USD prices", async () => {
    let sentBody: unknown;
    const res = await checkDomainAvailability(["Example.COM.", "acme-app.dev", "example.com"], {
      fetchImpl: async (_url, init) => {
        sentBody = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({
          results: [
            {
              domain: "acme-app.dev",
              available: true,
              years: 1,
              price: 13,
              renewalPrice: 13,
              premium: false,
            },
            {
              domain: "example.com",
              available: false,
            },
          ],
        });
      },
    });

    assert.deepEqual(sentBody, { domains: ["example.com", "acme-app.dev"] });
    assert.equal(res.count, 2);
    assert.deepEqual(res.results, [
      { domain: "example.com", available: false },
      {
        domain: "acme-app.dev",
        available: true,
        years: 1,
        price: 13,
        currency: "USD",
        renewalPrice: 13,
        premium: false,
      },
    ]);
  });

  it("validates domain names, batch bounds, and upstream HTTP failures", async () => {
    assert.throws(() => assertValidDomainName("localhost"), /valid domain name/);
    assert.throws(() => assertValidDomainName("../etc/passwd"), /valid domain name/);
    await assert.rejects(() => checkDomainAvailability([]), /between 1 and 50/);
    await assert.rejects(
      () =>
        checkDomainAvailability(["example.com"], {
          fetchImpl: async () => new Response("rate limit exceeded", { status: 429 }),
        }),
      /HTTP 429: rate limit exceeded/,
    );
  });
});

describe("vercel DNS record tools (RPT-0151)", () => {
  it("normalizes apex '@' and relative subdomain record names", () => {
    assert.equal(normalizeDnsRecordName("@"), "");
    assert.equal(normalizeDnsRecordName(""), "");
    assert.equal(normalizeDnsRecordName("_dmarc"), "_dmarc");
    assert.equal(normalizeDnsRecordName("*.preview"), "*.preview");
    assert.equal(normalizeDnsRecordName("api.v2."), "api.v2");
    assert.throws(() => normalizeDnsRecordName("-bad"), /valid relative record name/);
    assert.throws(() => normalizeDnsRecordName("a..b"), /valid relative record name/);
  });

  it("lists and filters DNS records by type and apex/subdomain name", async () => {
    const { ctx } = makeFakeContext(() => ({}));
    let capturedPath = "";
    let capturedQuery: Record<string, string | number | undefined> | undefined;

    const res = await listDnsRecords(
      { domain: "Example.com.", type: "TXT", name: "@" },
      ctx,
      async (_c, path, query) => {
        capturedPath = path;
        capturedQuery = query;
        return {
          records: [
            { id: "rec_root_txt", name: "", type: "TXT", value: "v=spf1 ~all", ttl: 60 },
            { id: "rec_sub_txt", name: "_dmarc", type: "TXT", value: "v=DMARC1; p=none", ttl: 60 },
            { id: "rec_root_a", name: "", type: "A", value: "198.51.100.10", ttl: 60 },
          ],
          pagination: { count: 3, next: null },
        } as never;
      },
    );

    assert.equal(capturedPath, "/v5/domains/example.com/records");
    assert.equal(capturedQuery?.limit, 100);
    assert.equal(res.domain, "example.com");
    assert.equal(res.count, 1);
    assert.equal(res.records[0]?.id, "rec_root_txt");
  });

  it("creates A, MX, and SRV records via stdin JSON and enforces type-specific fields", async () => {
    const { ctx, calls } = makeFakeContext(() => ({ uid: "rec_created12345" }));

    const createdA = await createDnsRecord(
      {
        domain: "example.com",
        type: "A",
        name: "@",
        value: "198.51.100.42",
        ttl: 300,
        comment: "droplet ingress",
      },
      ctx,
    );
    assert.equal(createdA.recordId, "rec_created12345");
    assert.equal(createdA.name, "");
    assert.deepEqual(calls[0]?.args, [
      "api",
      "/v2/domains/example.com/records?teamId=team_demo_123",
      "-X",
      "POST",
      "--input",
      "-",
      "--raw",
    ]);
    assert.deepEqual(JSON.parse(calls[0]?.options?.input ?? "{}"), {
      name: "",
      type: "A",
      ttl: 300,
      value: "198.51.100.42",
      comment: "droplet ingress",
    });

    await createDnsRecord(
      {
        domain: "example.com",
        type: "MX",
        name: "@",
        value: "mail.example.com",
        mxPriority: 10,
      },
      ctx,
    );
    assert.equal(JSON.parse(calls[1]?.options?.input ?? "{}").mxPriority, 10);

    await createDnsRecord(
      {
        domain: "example.com",
        type: "SRV",
        name: "_sip._tcp",
        srv: { priority: 10, weight: 5, port: 5060, target: "sip.example.com" },
      },
      ctx,
    );
    assert.deepEqual(JSON.parse(calls[2]?.options?.input ?? "{}").srv, {
      priority: 10,
      weight: 5,
      port: 5060,
      target: "sip.example.com",
    });

    await assert.rejects(
      () =>
        createDnsRecord(
          { domain: "example.com", type: "MX", name: "@", value: "mail.example.com" },
          ctx,
        ),
      /mxPriority/,
    );
    await assert.rejects(
      () => createDnsRecord({ domain: "example.com", type: "SRV", name: "_sip._tcp" }, ctx),
      /require `srv`/,
    );
    await assert.rejects(
      () =>
        createDnsRecord(
          {
            domain: "example.com",
            type: "A",
            name: "api",
            value: "198.51.100.1",
            mxPriority: 10,
          },
          ctx,
        ),
      /only valid for MX/,
    );
  });

  it("updates DNS records via PATCH and rejects empty patches", async () => {
    const { ctx, calls } = makeFakeContext(() => ({
      id: "rec_abcdef123456",
      name: "",
      type: "A",
      value: "198.51.100.99",
      ttl: 120,
    }));

    const updated = await updateDnsRecord(
      {
        recordId: "rec_abcdef123456",
        name: "@",
        value: "198.51.100.99",
        ttl: 120,
      },
      ctx,
    );
    assert.equal(updated.id, "rec_abcdef123456");
    assert.deepEqual(calls[0]?.args, [
      "api",
      "/v1/domains/records/rec_abcdef123456?teamId=team_demo_123",
      "-X",
      "PATCH",
      "--input",
      "-",
      "--raw",
    ]);
    assert.deepEqual(JSON.parse(calls[0]?.options?.input ?? "{}"), {
      name: "",
      value: "198.51.100.99",
      ttl: 120,
    });

    await assert.rejects(
      () => updateDnsRecord({ recordId: "rec_abcdef123456" }, ctx),
      /at least one field/,
    );
  });

  it("verifies domain ownership before deleting a DNS record with --confirm-name", async () => {
    const { ctx, calls } = makeFakeContext((args) => {
      if (args[0] === "dns" && args[1] === "inspect") {
        return { id: "rec_abcdef123456", domain: "example.com", type: "A" };
      }
      return "Removed";
    });

    const deleted = await deleteDnsRecord(
      { domain: "Example.com.", recordId: "rec_abcdef123456" },
      ctx,
    );
    assert.deepEqual(deleted, {
      deleted: true,
      domain: "example.com",
      recordId: "rec_abcdef123456",
    });
    assert.deepEqual(calls[0]?.args, [
      "dns",
      "inspect",
      "rec_abcdef123456",
      "--json",
      "--scope",
      "team_demo_123",
    ]);
    assert.deepEqual(calls[1]?.args, [
      "dns",
      "remove",
      "rec_abcdef123456",
      "--confirm-name",
      "rec_abcdef123456",
      "--scope",
      "team_demo_123",
    ]);

    const { ctx: wrongDomainCtx } = makeFakeContext(() => ({
      id: "rec_abcdef123456",
      domain: "other.org",
    }));
    await assert.rejects(
      () =>
        deleteDnsRecord({ domain: "example.com", recordId: "rec_abcdef123456" }, wrongDomainCtx),
      /belongs to domain "other\.org"/,
    );
  });

  it("verifies domain DNS status, attaches domains to projects, and buys domains with registrant defaults (#384)", async () => {
    const { ctx, calls } = makeFakeContext(() => ({ verified: false, reason: "missing TXT" }));
    const verified = await verifyDomain(
      { domain: "Example.com.", project: "web", strict: true },
      ctx,
    );
    assert.deepEqual(verified, { verified: false, reason: "missing TXT" });
    assert.deepEqual(calls[0]?.args, [
      "domains",
      "verify",
      "example.com",
      "--json",
      "--scope",
      "team_demo_123",
      "--project",
      "web",
      "--strict",
    ]);
    assert.deepEqual(calls[0]?.options?.okCodes, [0, 1]);

    await addDomain(
      {
        domain: "www.example.com",
        project: "web",
        redirect: "example.com",
        redirectStatusCode: "308",
      },
      ctx,
    );
    assert.deepEqual(calls[1]?.args, [
      "domains",
      "add",
      "www.example.com",
      "web",
      "--json",
      "--scope",
      "team_demo_123",
      "--redirect",
      "example.com",
      "--redirect-status-code",
      "308",
    ]);
    await assert.rejects(
      () => addDomain({ domain: "www.example.com", redirect: "example.com" }, ctx),
      /require `project`/,
    );

    ctx.provider.registrant = {
      firstName: "Jane",
      lastName: "Doe",
      phone: "+15551234567",
      country: "us",
    };
    await buyDomain(
      { domain: "Example.dev.", amount: "11.90", autoRenew: true, noWait: true },
      ctx,
    );
    assert.deepEqual(calls[2]?.args, [
      "domains",
      "buy",
      "example.dev",
      "--amount",
      "11.90",
      "--auto-renew",
      "--first-name",
      "Jane",
      "--last-name",
      "Doe",
      "--phone",
      "+15551234567",
      "--json",
      "--scope",
      "team_demo_123",
      "--use-billing-details",
      "--country",
      "US",
      "--no-wait",
    ]);
    assert.equal(domainBuyConfirmFor("Example.dev.", "11.90"), "buy:example.dev:11.90");

    ctx.provider.registrant = null;
    await assert.rejects(
      () => buyDomain({ domain: "example.dev", amount: "11.90", autoRenew: false }, ctx),
      /Missing required registrant field/,
    );
    await assert.rejects(
      () =>
        buyDomain(
          {
            domain: "example.dev",
            amount: "11.90",
            autoRenew: false,
            firstName: "Jane",
            lastName: "Doe",
            phone: "555-1234",
          },
          ctx,
        ),
      /leading country code/,
    );
  });

  it("registers all 8 domain/DNS tools on ops-vercel and prompts on DNS/domain shell mutations", () => {
    const byName = new Map(vercel.tools.map((t) => [t.name, t]));
    assert.equal(byName.get("vercel_domain_availability")?.tier, "read");
    assert.equal(byName.get("vercel_domain_verify")?.tier, "read");
    assert.equal(byName.get("vercel_dns_records")?.tier, "read");
    assert.equal(byName.get("vercel_domain_add")?.tier, "write");
    assert.equal(byName.get("vercel_dns_record_create")?.tier, "write");
    assert.equal(byName.get("vercel_dns_record_update")?.tier, "write");
    assert.equal(byName.get("vercel_dns_record_delete")?.tier, "privileged");
    assert.equal(byName.get("vercel_domain_buy")?.tier, "privileged");
    assert.equal(
      byName
        .get("vercel_domain_buy")
        ?.confirm?.({ domain: "Example.com.", amount: "11.90", autoRenew: true } as never),
      "buy:example.com:11.90",
    );
    assert.equal(
      byName
        .get("vercel_dns_record_delete")
        ?.confirm?.({ domain: "Example.com.", recordId: "rec_abcdef123456" } as never),
      "example.com/rec_abcdef123456",
    );

    assert.equal(
      evaluateShell(
        "vercel dns update rec_abcdef123456 --value 198.51.100.1",
        vercel.shellRules ?? [],
      ).permission,
      "ask",
    );
    assert.equal(
      evaluateShell("vercel domains renew example.com", vercel.shellRules ?? []).permission,
      "ask",
    );
  });
});
