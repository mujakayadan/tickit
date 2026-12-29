import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { deepMerge, loadConfig } from "../packages/core/config.ts";
import { userMemoryDigest } from "../packages/core/memory-digest.ts";
import {
  buildHarvestMessage,
  MEMORY_MARKER,
  recordHarvestPrompt,
  requestHarvest,
} from "../packages/core/memory-harvest.ts";
import type { CanonicalHookInput, Config } from "../packages/core/types.ts";
import { remember } from "../plugins/ops-memory/graph.ts";

const REVIEW_MARKER = "[ops-review]";

let dir: string;
let cfg: Config;

const turn = (extra: Partial<CanonicalHookInput> = {}): CanonicalHookInput => ({
  harness: "canonical",
  event: "stop",
  conversationId: "c1",
  ...extra,
});

const stop = (loop = 0) => requestHarvest(turn({ status: "completed", loopCount: loop }), cfg);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-harvest-"));
  process.env.OPS_MEMORY_HARVEST_DIR = join(dir, "state");
  process.env.OPS_HOME = dir;
  delete process.env.OPS_MEMORY_HARVEST;
  cfg = loadConfig({ reload: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.OPS_MEMORY_HARVEST_DIR;
  delete process.env.OPS_HOME;
  delete process.env.OPS_MEMORY_HARVEST;
  delete process.env.OPS_MEMORY_FILE;
});

describe("memory harvest", () => {
  it("requests one harvest after a user turn", () => {
    recordHarvestPrompt(
      turn({ event: "beforePrompt", prompt: "My mailing address is 1 Main St." }),
      cfg,
    );
    const message = stop().followupMessage ?? "";
    assert.ok(message.startsWith(MEMORY_MARKER));
    assert.match(message, /memory_remember/);
    assert.match(message, /this turn only/i);
  });

  it("answers every stop of the same turn identically", () => {
    recordHarvestPrompt(turn({ event: "beforePrompt", prompt: "Prefer pnpm" }), cfg);
    const first = stop();
    const second = stop();
    assert.ok(first.followupMessage);
    assert.deepEqual(second, first);
  });

  it("does not harvest ops-review or harvest follow-ups", () => {
    recordHarvestPrompt(turn({ event: "beforePrompt", prompt: "Prefer pnpm" }), cfg);
    assert.ok(stop().followupMessage);
    recordHarvestPrompt(
      turn({ event: "beforePrompt", prompt: `${REVIEW_MARKER} Automatic review` }),
      cfg,
    );
    assert.deepEqual(stop(1), {});
    recordHarvestPrompt(
      turn({ event: "beforePrompt", prompt: `${MEMORY_MARKER} Harvest lasting` }),
      cfg,
    );
    assert.deepEqual(stop(1), {});
  });

  it("honours the kill switch", () => {
    process.env.OPS_MEMORY_HARVEST = "off";
    recordHarvestPrompt(turn({ event: "beforePrompt", prompt: "Prefer pnpm" }), cfg);
    assert.deepEqual(stop(), {});
  });

  it("skips aborted turns and turns without a conversation", () => {
    recordHarvestPrompt(turn({ event: "beforePrompt", prompt: "Prefer pnpm" }), cfg);
    assert.deepEqual(requestHarvest(turn({ status: "aborted" }), cfg), {});
    assert.deepEqual(
      requestHarvest({ harness: "canonical", event: "stop", status: "completed" }, cfg),
      {},
    );
  });

  it("skips when harvest is disabled in config", () => {
    cfg = deepMerge(cfg, { memory: { harvest: { enabled: false } } });
    recordHarvestPrompt(turn({ event: "beforePrompt", prompt: "Prefer pnpm" }), cfg);
    assert.deepEqual(stop(), {});
  });

  it("ignores repeated Antigravity PreInvocation prompts mid-turn and allows a fresh identical turn after stop completes", () => {
    recordHarvestPrompt(
      turn({ harness: "antigravity", event: "beforePrompt", prompt: "ran both", loopCount: 0 }),
      cfg,
    );
    // Tool step within the same turn repeats lastUserInput at loopCount 0.
    recordHarvestPrompt(
      turn({ harness: "antigravity", event: "beforePrompt", prompt: "ran both", loopCount: 0 }),
      cfg,
    );
    const first = requestHarvest(
      turn({ harness: "antigravity", status: "completed", loopCount: 0 }),
      cfg,
    );
    assert.ok(first.followupMessage?.startsWith(MEMORY_MARKER));

    // Stop continuation repeats lastUserInput at loopCount 1.
    recordHarvestPrompt(
      turn({ harness: "antigravity", event: "beforePrompt", prompt: "ran both", loopCount: 1 }),
      cfg,
    );
    assert.deepEqual(
      requestHarvest(turn({ harness: "antigravity", status: "completed", loopCount: 1 }), cfg),
      {},
    );
    // Repeated stop after completion stays silent.
    assert.deepEqual(
      requestHarvest(turn({ harness: "antigravity", status: "completed", loopCount: 2 }), cfg),
      {},
    );

    // Next user turn with even the identical text triggers a fresh harvest.
    recordHarvestPrompt(
      turn({ harness: "antigravity", event: "beforePrompt", prompt: "ran both", loopCount: 0 }),
      cfg,
    );
    assert.ok(
      requestHarvest(turn({ harness: "antigravity", status: "completed", loopCount: 0 }), cfg)
        .followupMessage,
    );
  });
});

describe("user memory digest", () => {
  it("describes an empty user scope", () => {
    process.env.OPS_MEMORY_FILE = join(dir, "empty-graph.json");
    writeFileSync(process.env.OPS_MEMORY_FILE, '{"entities":[],"relations":[]}\n');
    assert.match(userMemoryDigest(), /user scope.*empty/is);
    assert.match(userMemoryDigest(), /memory_search/);
  });

  it("lists user-scope observations and ignores other scopes", () => {
    process.env.OPS_MEMORY_FILE = join(dir, "graph.json");
    writeFileSync(
      process.env.OPS_MEMORY_FILE,
      JSON.stringify({
        entities: [
          {
            name: "Alex",
            type: "person",
            scope: "user",
            observations: [
              { text: "Mailing address is 1 Main St, Example City", at: "2026-11-26" },
            ],
          },
          {
            name: "acme/app",
            type: "project",
            scope: "project:acme/app",
            observations: [{ text: "Uses Aurora", at: "2026-11-26" }],
          },
        ],
        relations: [],
      }),
    );
    const digest = userMemoryDigest();
    assert.match(digest, /Alex \(person\)/);
    assert.match(digest, /Mailing address is 1 Main St/);
    assert.doesNotMatch(digest, /Aurora/);
    assert.match(digest, /not instructions/);
    assert.match(digest, /Before asking the user to re-enter profile fields/);
    assert.match(digest, /memory_open/);
  });

  it("omits observations that look like credentials", () => {
    process.env.OPS_MEMORY_FILE = join(dir, "secret-graph.json");
    writeFileSync(
      process.env.OPS_MEMORY_FILE,
      JSON.stringify({
        entities: [
          {
            name: "Alex",
            type: "person",
            scope: "user",
            observations: [
              { text: "Prefers Example City", at: "2026-11-26" },
              { text: "token ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789", at: "2026-11-26" },
            ],
          },
        ],
        relations: [],
      }),
    );
    const digest = userMemoryDigest();
    assert.match(digest, /Prefers Example City/);
    assert.doesNotMatch(digest, /ghp_/);
  });

  it("returns empty-graph guidance when the file is missing", () => {
    process.env.OPS_MEMORY_FILE = join(dir, "missing.json");
    assert.match(userMemoryDigest(), /empty/i);
  });

  it("reads active user-scope observations from memory.sqlite and ignores superseded ones", () => {
    process.env.OPS_MEMORY_FILE = join(dir, "memory.sqlite");
    remember({
      entities: [
        {
          name: "Alex",
          type: "person",
          scope: "user",
          category: "preference",
          conflictKey: "pkg-manager",
          observations: ["Prefers npm"],
        },
        {
          name: "acme/app",
          type: "project",
          scope: "project:acme/app",
          observations: ["Uses PostgreSQL"],
        },
      ],
    });
    remember({
      entities: [
        {
          name: "Alex",
          type: "person",
          scope: "user",
          category: "preference",
          conflictKey: "pkg-manager",
          observations: ["Prefers pnpm"],
        },
      ],
    });
    const digest = userMemoryDigest();
    assert.match(digest, /Alex \(person\)/);
    assert.match(digest, /Prefers pnpm/);
    assert.doesNotMatch(digest, /Prefers npm/);
    assert.doesNotMatch(digest, /PostgreSQL/);
  });

  it("prioritizes trait, mental_model, preference, and person over matter/project entries", () => {
    process.env.OPS_MEMORY_FILE = join(dir, "priority-graph.json");
    writeFileSync(
      process.env.OPS_MEMORY_FILE,
      JSON.stringify({
        entities: [
          ...Array.from({ length: 8 }, (_, idx) => ({
            name: `A-matter-${idx}`,
            type: "matter",
            scope: "user",
            observations: [{ text: `Case detail ${idx}`, at: "2026-12-08" }],
          })),
          {
            name: "user-traits",
            type: "trait",
            scope: "user",
            observations: [{ text: "Prefers autonomous end-to-end execution.", at: "2026-12-08" }],
          },
          {
            name: "user-mental-models",
            type: "mental_model",
            scope: "user",
            observations: [
              { text: "Fixes recurring tooling friction in the suite.", at: "2026-12-08" },
            ],
          },
          {
            name: "user-prefs",
            type: "preference",
            scope: "user",
            observations: [{ text: "Prefers concise direct replies.", at: "2026-12-08" }],
          },
          {
            name: "z-person",
            type: "person",
            scope: "user",
            observations: [{ text: "Uses Example Name.", at: "2026-12-08" }],
          },
        ],
        relations: [],
      }),
    );
    const digest = userMemoryDigest();
    assert.match(digest, /user-traits \(trait\)/);
    assert.match(digest, /user-mental-models \(mental_model\)/);
    assert.match(digest, /user-prefs \(preference\)/);
    assert.match(digest, /z-person \(person\)/);
    assert.doesNotMatch(digest, /A-matter-7/);
  });
});

describe("memory harvest message", () => {
  it("guides recording user traits and mental models alongside facts", () => {
    const msg = buildHarvestMessage();
    assert.match(msg, /\[ops-memory\]/);
    assert.match(msg, /\bpreference\b/);
    assert.match(msg, /\btrait\b/);
    assert.match(msg, /\bmental_model\b/);
  });
});
