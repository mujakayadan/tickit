import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { loadConfig, providerConfig } from "../packages/core/config.ts";
import type { Cli } from "../packages/core/types.ts";
import { extractVerificationFromMessage } from "../packages/core/verification-mail.ts";
import google, { parseGogMessage } from "../plugins/ops-google/provider.ts";

describe("gog gmail message parsing for verification emails", () => {
  it("parses nested gog gmail get JSON with numeric internalDate and subdomain OTP", () => {
    const raw = {
      message: {
        id: "1a277a1d4a5d91b0",
        internalDate: 1797303424000,
        headers: {
          date: "Mon, 14 Dec 2026 21:57:04 -0500",
          from: "Example Auth <sign-in@codes.example.com>",
          subject: "Your sign-in code is 482913",
        },
        body: "Use code 482913 or open https://app.example.com/auth/verify?token=abc123 to continue. Ignore https://evil.test/phish.",
      },
    };

    const parsed = parseGogMessage(raw);
    assert.equal(parsed.from, "Example Auth <sign-in@codes.example.com>");
    assert.equal(parsed.subject, "Your sign-in code is 482913");
    assert.equal(parsed.timestampMs, 1797303424000);
    assert.equal(parsed.dateRaw, "2026-12-15T02:57:04.000Z");

    const extracted = extractVerificationFromMessage({
      from: parsed.from,
      subject: parsed.subject,
      body: parsed.body,
      expectedDomain: "example.com",
      receivedAt: parsed.dateRaw,
    });
    assert.equal(extracted.matched, true);
    assert.deepEqual(extracted.codes, ["482913"]);
    assert.deepEqual(extracted.links, ["https://app.example.com/auth/verify?token=abc123"]);
  });

  it("parses flat message payloads with string internalDate", () => {
    const parsed = parseGogMessage({
      from: "noreply@example.com",
      subject: "Verify email",
      text: "Your verification code: 739104",
      internalDate: "1797303424000",
    });
    assert.equal(parsed.from, "noreply@example.com");
    assert.equal(parsed.subject, "Verify email");
    assert.equal(parsed.body, "Your verification code: 739104");
    assert.equal(parsed.timestampMs, 1797303424000);
  });

  it("google_whoami falls back via --check past an expired alphabetically-first account", async () => {
    const whoami = google.tools.find((t) => t.name === "google_whoami");
    assert.ok(whoami);
    const seenArgs: string[][] = [];
    const cli = (async (args: string[]) => {
      seenArgs.push(args);
      if (args.includes("auth") && args.includes("list") && !args.includes("--check")) {
        return {
          accounts: [
            { email: "alpha-expired@example.com", services: ["gmail"] },
            { email: "beta-valid@example.com", services: ["gmail"] },
          ],
        };
      }
      if (args.includes("auth") && args.includes("list") && args.includes("--check")) {
        return {
          accounts: [
            { email: "alpha-expired@example.com", valid: false, services: ["gmail"] },
            { email: "beta-valid@example.com", valid: true, services: ["gmail"] },
          ],
        };
      }
      if (args.includes("--account") && args.includes("alpha-expired@example.com")) {
        throw new Error("gog exited with code 4: OAuth token expired or revoked (invalid_grant)");
      }
      if (args.includes("--account") && args.includes("beta-valid@example.com")) {
        return { email: "beta-valid@example.com", name: "Beta User" };
      }
      throw new Error(`Unexpected gog args: ${args.join(" ")}`);
    }) as Cli;

    const cfg = loadConfig();
    const res = (await whoami.run(
      {},
      { tier: "read", cfg, provider: providerConfig("google", cfg), cli },
    )) as {
      account: string;
      email: string;
      accounts: Array<{ email?: string; valid?: boolean }>;
    };
    assert.equal(res.account, "beta-valid@example.com");
    assert.equal(res.email, "beta-valid@example.com");
    assert.equal(res.accounts.find((a) => a.email === "alpha-expired@example.com")?.valid, false);
    assert.ok(seenArgs.some((a) => a.includes("--check")));
  });
});
