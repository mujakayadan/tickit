import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { loadConfig } from "../packages/core/config.ts";
import type { Provider } from "../packages/core/types.ts";
import {
  writeYouTubeCredentials,
  YOUTUBE_DEFAULT_SCOPE,
  youtubeCredentialsPath,
} from "../plugins/ops-google/youtube-auth.ts";
import { gitConfigEnvRow, googleYouTubeRow, readHubRow, signInFix } from "../scripts/doctor.ts";

const tempDirs: string[] = [];
const prevOpsConfig = process.env.OPS_CONFIG;

const fakeProvider: Provider = {
  id: "demo",
  displayName: "Demo",
  version: "1.0.0",
  bin: "demo",
  onboarding: {
    signIn: { command: "demo login", note: "run in terminal" },
    skill: "demo-setup",
  },
  tools: [],
};

function configFromJson(json: unknown): ReturnType<typeof loadConfig> {
  const dir = mkdtempSync(join(tmpdir(), "ops-doctor-test-"));
  tempDirs.push(dir);
  const file = join(dir, "config.json");
  writeFileSync(file, JSON.stringify(json));
  process.env.OPS_CONFIG = file;
  return loadConfig({ reload: true });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  if (prevOpsConfig === undefined) delete process.env.OPS_CONFIG;
  else process.env.OPS_CONFIG = prevOpsConfig;
  loadConfig({ reload: true });
});

describe("doctor signInFix", () => {
  it("handles partial credentials missing args or env without throwing", () => {
    const envOnly = signInFix(
      fakeProvider,
      "read",
      configFromJson({ providers: { demo: { credentials: { read: { env: { DEMO: "1" } } } } } }),
    );
    assert.match(envOnly, /providers\.demo\.credentials\.read/);

    const argsOnly = signInFix(
      fakeProvider,
      "read",
      configFromJson({ providers: { demo: { credentials: { read: { args: ["--p"] } } } } }),
    );
    assert.match(argsOnly, /providers\.demo\.credentials\.read/);

    const empty = signInFix(
      fakeProvider,
      "read",
      configFromJson({ providers: { demo: { credentials: { read: {} } } } }),
    );
    assert.match(empty, /in your terminal: demo login — run in terminal; see the demo-setup skill/);

    const noCfg = signInFix(fakeProvider, "read", undefined);
    assert.match(noCfg, /in your terminal: demo login/);
  });
});

describe("doctor readHubRow", () => {
  it("reports healthy, restarted, missing-route, occupied, and idle-shutdown states with clear fixes", () => {
    const ok = readHubRow({
      health: { pid: 100, port: 47821, servers: ["control", "models"] },
      listener: { listening: true, pid: 100 },
      expectedServers: ["control", "models"],
    });
    assert.equal(ok.status, "OK");
    assert.match(ok.detail, /pid 100 \(2 servers\)/);

    const restarted = readHubRow({
      health: { pid: 101, port: 47821, servers: ["control", "models"] },
      listener: { listening: true, pid: 101 },
      restarted: true,
      expectedServers: ["control", "models"],
    });
    assert.equal(restarted.status, "OK");
    assert.match(restarted.detail, /restarted.*resumed sessions/i);

    const missingRoute = readHubRow({
      health: { pid: 102, port: 47821, servers: ["control"] },
      listener: { listening: true, pid: 102 },
      expectedServers: ["control", "models"],
    });
    assert.equal(missingRoute.status, "WARN");
    assert.match(missingRoute.detail, /missing route\(s\): models/);
    assert.match(missingRoute.fix ?? "", /ops serve --restart/);

    const occupied = readHubRow({
      health: undefined,
      listener: { listening: true, pid: 555 },
    });
    assert.equal(occupied.status, "FAIL");
    assert.match(occupied.fix ?? "", /ops serve --restart/);

    const down = readHubRow({
      health: undefined,
      listener: { listening: false },
    });
    assert.equal(down.status, "WARN");
    assert.match(down.detail, /connection refused.*idle timeout.*resumed session/i);
    assert.match(down.fix ?? "", /ops serve --background/);
  });
});

describe("doctor googleYouTubeRow", () => {
  it("reports WARN when disconnected, OK when connected or refreshable, and FAIL when invalid or unrefreshable", () => {
    const home = mkdtempSync(join(tmpdir(), "ops-doctor-yt-"));
    tempDirs.push(home);
    const env: NodeJS.ProcessEnv = { OPS_HOME: home };
    const now = 1_750_000_000_000;

    const disconnected = googleYouTubeRow(env, now);
    assert.equal(disconnected.area, "google");
    assert.equal(disconnected.check, "youtube oauth");
    assert.equal(disconnected.status, "WARN");
    assert.equal(disconnected.fix, "ops google youtube-login");

    writeYouTubeCredentials(
      {
        version: 1,
        type: "youtube_oauth_desktop",
        clientId: "123.apps.googleusercontent.com",
        scopes: [YOUTUBE_DEFAULT_SCOPE],
        accessToken: "ya29.valid",
        refreshToken: "1//rt",
        expiresAt: now + 3_600_000,
        updatedAt: now,
      },
      env,
    );
    const ok = googleYouTubeRow(env, now);
    assert.equal(ok.status, "OK");
    assert.match(ok.detail, /youtube\.force-ssl/);

    writeYouTubeCredentials(
      {
        version: 1,
        type: "youtube_oauth_desktop",
        clientId: "123.apps.googleusercontent.com",
        scopes: [YOUTUBE_DEFAULT_SCOPE],
        accessToken: "ya29.expired",
        refreshToken: "1//rt",
        expiresAt: now - 1000,
        updatedAt: now - 3_600_000,
      },
      env,
    );
    const refreshable = googleYouTubeRow(env, now);
    assert.equal(refreshable.status, "OK");
    assert.match(refreshable.detail, /refresh token stored/);

    writeYouTubeCredentials(
      {
        version: 1,
        type: "youtube_oauth_desktop",
        clientId: "123.apps.googleusercontent.com",
        scopes: [YOUTUBE_DEFAULT_SCOPE],
        accessToken: "ya29.expired",
        refreshToken: "",
        expiresAt: now - 1000,
        updatedAt: now - 3_600_000,
      },
      env,
    );
    const unrefreshable = googleYouTubeRow(env, now);
    assert.equal(unrefreshable.status, "FAIL");
    assert.equal(unrefreshable.fix, "ops google youtube-login");

    writeFileSync(youtubeCredentialsPath(env), "{corrupt-json");
    const corrupt = googleYouTubeRow(env, now);
    assert.equal(corrupt.status, "FAIL");
    assert.equal(corrupt.fix, "ops google youtube-login");
  });
});

describe("doctor gitConfigEnvRow", () => {
  it("returns null for unset, zero, or complete GIT_CONFIG_COUNT pairs and WARN when GIT_CONFIG_VALUE_<i> is missing or lost on Windows", () => {
    assert.equal(gitConfigEnvRow({}), null);
    assert.equal(gitConfigEnvRow({ GIT_CONFIG_COUNT: "0" }), null);
    assert.equal(
      gitConfigEnvRow(
        {
          GIT_CONFIG_COUNT: "2",
          GIT_CONFIG_KEY_0: "core.autocrlf",
          GIT_CONFIG_VALUE_0: "false",
          GIT_CONFIG_KEY_1: "fetch.prune",
          GIT_CONFIG_VALUE_1: "true",
        },
        "win32",
      ),
      null,
    );

    const missingVal = gitConfigEnvRow({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
      GIT_CONFIG_KEY_1: "http.extraHeader",
    });
    assert.ok(missingVal);
    assert.equal(missingVal.area, "git");
    assert.equal(missingVal.status, "WARN");
    assert.match(missingVal.detail, /GIT_CONFIG_VALUE_1/);
    assert.match(missingVal.detail, /exit 128/);
    assert.match(missingVal.fix ?? "", /GIT_CONFIG_COUNT/);

    // Empty string GIT_CONFIG_VALUE_0 on Windows is dropped when Python/PowerShell hooks invoke git.
    const emptyWin = gitConfigEnvRow(
      {
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "credential.helper",
        GIT_CONFIG_VALUE_0: "",
      },
      "win32",
    );
    assert.ok(emptyWin);
    assert.equal(emptyWin.area, "git");
    assert.equal(emptyWin.status, "WARN");
    assert.match(emptyWin.detail, /GIT_CONFIG_VALUE_0/);
    assert.equal(
      gitConfigEnvRow(
        {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
        },
        "linux",
      ),
      null,
    );

    const invalidCount = gitConfigEnvRow({ GIT_CONFIG_COUNT: "abc" });
    assert.ok(invalidCount);
    assert.equal(invalidCount.area, "git");
    assert.equal(invalidCount.status, "WARN");
  });
});
