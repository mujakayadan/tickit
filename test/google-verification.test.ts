import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { loadConfig, providerConfig } from "../packages/core/config.ts";
import type { Cli } from "../packages/core/types.ts";
import { extractVerificationFromMessage } from "../packages/core/verification-mail.ts";
import { POSIX_STANDARD_BIN_DIRS } from "../plugins/ops-google/gog-cli.ts";
import google, {
  normalizeGogRemediation,
  parseGogMessage,
  resolveGogBinary,
} from "../plugins/ops-google/provider.ts";
import {
  writeYouTubeCredentials,
  YOUTUBE_DEFAULT_SCOPE,
} from "../plugins/ops-google/youtube-auth.ts";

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
      youtubeConnected: boolean;
      accounts: Array<{ email?: string; valid?: boolean }>;
    };
    assert.equal(res.account, "beta-valid@example.com");
    assert.equal(res.email, "beta-valid@example.com");
    assert.equal(res.accounts.find((a) => a.email === "alpha-expired@example.com")?.valid, false);
    assert.equal(typeof res.youtubeConnected, "boolean");
    assert.ok(seenArgs.some((a) => a.includes("--check")));
  });

  it("google_whoami falls back to another valid account even when `gog auth list --check` exits non-zero (RPT-0116)", async () => {
    const whoami = google.tools.find((t) => t.name === "google_whoami");
    assert.ok(whoami);
    const cli = (async (args: string[]) => {
      if (args.includes("auth") && args.includes("list") && !args.includes("--check")) {
        return {
          accounts: [
            { email: "alpha-expired@example.com", services: ["gmail"] },
            { email: "beta-valid@example.com", services: ["gmail", "calendar"] },
          ],
        };
      }
      if (args.includes("auth") && args.includes("list") && args.includes("--check")) {
        throw new Error(
          "gog exited with code 4: OAuth token expired or revoked (invalid_grant); run 'gog auth add alpha-expired@example.com' to re-authorize.",
        );
      }
      if (args.includes("--account") && args.includes("alpha-expired@example.com")) {
        throw new Error(
          "gog exited with code 4: OAuth token expired or revoked (invalid_grant); run 'gog auth add alpha-expired@example.com' to re-authorize.",
        );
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
      youtubeConnected: boolean;
      accounts: Array<{ email?: string; valid?: boolean }>;
    };
    assert.equal(res.account, "beta-valid@example.com");
    assert.equal(res.email, "beta-valid@example.com");
    assert.equal(res.accounts.find((a) => a.email === "alpha-expired@example.com")?.valid, false);
  });

  it("google_whoami reports youtubeConnected and rewrites `gog auth add` to `ops google login` when all gog accounts fail (RPT-0116)", async () => {
    const whoami = google.tools.find((t) => t.name === "google_whoami");
    assert.ok(whoami);
    const prevOpsHome = process.env.OPS_HOME;
    const tempHome = mkdtempSync(join(tmpdir(), "ops-google-whoami-yt-"));
    process.env.OPS_HOME = tempHome;

    const failingCli = (async (args: string[]) => {
      if (args.includes("auth") && args.includes("list")) {
        return {
          accounts: [{ email: "expired@example.com", services: ["gmail"] }],
        };
      }
      throw new Error(
        "gog exited with code 4: OAuth token expired or revoked (invalid_grant); run 'gog auth add <email>' to re-authorize.",
      );
    }) as Cli;

    try {
      const cfg = loadConfig();

      await assert.rejects(
        async () =>
          whoami.run(
            {},
            { tier: "read", cfg, provider: providerConfig("google", cfg), cli: failingCli },
          ),
        (err: Error) => {
          assert.match(err.message, /ops google login expired@example\.com/);
          assert.match(err.message, /youtubeConnected: false/);
          assert.equal(/gog\s+auth\s+add/i.test(err.message), false);
          return true;
        },
      );

      writeYouTubeCredentials(
        {
          version: 1,
          type: "youtube_oauth_desktop",
          clientId: "1234567890-test.apps.googleusercontent.com",
          scopes: [YOUTUBE_DEFAULT_SCOPE],
          accessToken: "yt-test-access-token",
          refreshToken: "yt-test-refresh-token",
          expiresAt: Date.now() + 3_600_000,
          updatedAt: Date.now(),
        },
        { OPS_HOME: tempHome },
      );

      await assert.rejects(
        async () =>
          whoami.run(
            {},
            { tier: "read", cfg, provider: providerConfig("google", cfg), cli: failingCli },
          ),
        (err: Error) => {
          assert.match(err.message, /ops google login expired@example\.com/);
          assert.match(err.message, /youtubeConnected: true/);
          assert.match(err.message, /google_youtube_channel/);
          assert.equal(/gog\s+auth\s+add/i.test(err.message), false);
          return true;
        },
      );
    } finally {
      if (prevOpsHome === undefined) delete process.env.OPS_HOME;
      else process.env.OPS_HOME = prevOpsHome;
      rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("resolves gog binary across WinGet, Go bin, and POSIX install locations when stripped PATH omits it (RPT-0116)", async () => {
    const sandbox = mkdtempSync(join(tmpdir(), "ops-google-gog-bin-"));
    try {
      // 1. Windows WinGet Packages layout
      const localAppData = join(sandbox, "LocalAppData");
      const wingetPkg = join(
        localAppData,
        "Microsoft",
        "WinGet",
        "Packages",
        "steipete.gogcli_Microsoft.Winget.Source_8wekyb3d8bbwe",
      );
      mkdirSync(wingetPkg, { recursive: true });
      const wingetExe = join(wingetPkg, "gog.exe");
      writeFileSync(wingetExe, "stub", "utf8");

      const foundWinget = await resolveGogBinary(
        { PATH: "", LOCALAPPDATA: localAppData, USERPROFILE: join(sandbox, "NoGoHome") },
        "win32",
      );
      assert.equal(foundWinget, wingetExe);

      // 2. Windows USERPROFILE\go\bin fallback
      const winUserProfile = join(sandbox, "WinUser");
      const winGoBin = join(winUserProfile, "go", "bin");
      mkdirSync(winGoBin, { recursive: true });
      const winGoExe = join(winGoBin, "gog.exe");
      writeFileSync(winGoExe, "stub", "utf8");

      const foundWinGo = await resolveGogBinary(
        { PATH: "", LOCALAPPDATA: join(sandbox, "EmptyAppData"), USERPROFILE: winUserProfile },
        "win32",
      );
      assert.equal(foundWinGo, winGoExe);

      // 3. POSIX standard dirs + HOME/go/bin fallback
      assert.ok(POSIX_STANDARD_BIN_DIRS.includes("/opt/homebrew/bin"));
      assert.ok(POSIX_STANDARD_BIN_DIRS.includes("/usr/local/bin"));
      const posixHome = join(sandbox, "posix-home");
      const posixGoBin = join(posixHome, "go", "bin");
      mkdirSync(posixGoBin, { recursive: true });
      const posixGog = join(posixGoBin, "gog");
      writeFileSync(posixGog, "stub", "utf8");

      const foundPosix = await resolveGogBinary({ PATH: "", HOME: posixHome }, "linux");
      if (
        !POSIX_STANDARD_BIN_DIRS.some((sysDir) => {
          try {
            return readdirSync(sysDir).includes("gog");
          } catch {
            return false;
          }
        })
      ) {
        assert.equal(foundPosix, posixGog);
      } else {
        assert.ok(foundPosix);
      }
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it("contains zero stale `gog auth add` remediation strings anywhere in plugins/ops-google", () => {
    assert.equal(
      normalizeGogRemediation("run 'gog auth add <email>' to re-authorize."),
      "run 'ops google login <email>' to re-authorize.",
    );
    const walk = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) out.push(...walk(full));
        else if (/\.(?:ts|md|json)$/i.test(entry.name)) out.push(full);
      }
      return out;
    };
    const pluginRoot = join(process.cwd(), "plugins", "ops-google");
    for (const file of walk(pluginRoot)) {
      const text = readFileSync(file, "utf8");
      assert.equal(
        /\bgog\s+auth\s+add\b/i.test(text),
        false,
        `Stale 'gog auth add' found in ${file}`,
      );
    }
  });
});
