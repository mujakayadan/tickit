import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { loadConfig } from "../packages/core/config.ts";
import type { Provider } from "../packages/core/types.ts";
import { readHubRow, signInFix } from "../scripts/doctor.ts";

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
