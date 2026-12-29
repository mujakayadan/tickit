import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "vitest";
import { validate } from "../packages/core/schema.ts";
import {
  COMPACT_OBSERVATION_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  legacyJsonPath,
  loadGraph,
  memoryPath,
  queryGraph,
  remember,
  search,
  searchDb,
  statusDb,
} from "../plugins/ops-memory/graph.ts";
import memory from "../plugins/ops-memory/provider.ts";

let dir: string;
const saved = { home: process.env.OPS_HOME, memory: process.env.OPS_MEMORY_FILE };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-memory-sqlite-"));
  process.env.OPS_HOME = dir;
  delete process.env.OPS_MEMORY_FILE;
});

afterEach(() => {
  if (saved.home === undefined) delete process.env.OPS_HOME;
  else process.env.OPS_HOME = saved.home;
  if (saved.memory === undefined) delete process.env.OPS_MEMORY_FILE;
  else process.env.OPS_MEMORY_FILE = saved.memory;
  rmSync(dir, { recursive: true, force: true });
});

describe("ops-memory sqlite knowledge graph", () => {
  it("initializes memory.sqlite with WAL, foreign_keys, FTS5, and required tables", () => {
    const status = statusDb();
    assert.equal(status.backend, "sqlite");
    assert.equal(status.path, join(dir, "memory", "memory.sqlite"));
    assert.ok(existsSync(status.path));

    const db = new DatabaseSync(status.path, { readOnly: true });
    try {
      const tables = (
        db
          .prepare(
            "SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') ORDER BY name",
          )
          .all() as { name: string }[]
      ).map((r) => r.name);
      for (const expected of ["nodes", "observations", "edges", "episodes", "memory_fts"]) {
        assert.ok(tables.includes(expected), `missing table ${expected}`);
      }
      const fk = db.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      assert.equal(typeof fk.foreign_keys, "number");
    } finally {
      db.close();
    }
  });

  it("auto-migrates graph.json idempotently preserving original dates and renames to graph.json.migrated", () => {
    process.env.OPS_MEMORY_FILE = join(dir, "graph.json");
    const jsonFile = legacyJsonPath();
    writeFileSync(
      jsonFile,
      JSON.stringify({
        entities: [
          {
            name: "User",
            type: "person",
            scope: "user",
            observations: [{ text: "Prefers TypeScript", at: "2026-10-01" }],
          },
          {
            name: "acme/service",
            type: "project",
            scope: "project:acme/service",
            observations: [{ text: "Runs on Node 24", at: "2026-10-02" }],
          },
        ],
        relations: [{ from: "User", to: "acme/service", type: "maintains" }],
      }),
    );

    const graph = loadGraph();
    assert.equal(memoryPath(), join(dir, "graph.sqlite"));
    assert.equal(graph.entities.length, 2);
    assert.equal(graph.entities[0]?.observations[0]?.at, "2026-10-01");
    assert.equal(graph.entities[1]?.observations[0]?.at, "2026-10-02");
    assert.deepEqual(graph.relations, [{ from: "User", to: "acme/service", type: "maintains" }]);
    assert.equal(existsSync(jsonFile), false);
    assert.equal(existsSync(`${jsonFile}.migrated`), true);
    assert.ok(readFileSync(`${jsonFile}.migrated`, "utf8").includes("Prefers TypeScript"));

    // Idempotent on second load even if graph.json is recreated
    writeFileSync(
      jsonFile,
      JSON.stringify({
        entities: [{ name: "Extra", type: "concept", scope: "global", observations: [] }],
        relations: [],
      }),
    );
    const second = loadGraph();
    assert.equal(second.entities.length, 2);
  });

  it("handles conflictKey non-destructively with valid_to and superseded_by", () => {
    remember({
      entities: [
        {
          name: "User",
          type: "person",
          scope: "user",
          category: "preference",
          confidence: 0.9,
          conflictKey: "editor",
          properties: { role: "staff" },
          observations: ["Uses VS Code"],
        },
      ],
    });
    remember({
      entities: [
        {
          name: "User",
          type: "person",
          scope: "user",
          category: "preference",
          confidence: 0.95,
          conflictKey: "editor",
          properties: { team: "platform" },
          observations: ["Uses Cursor"],
        },
      ],
    });

    const active = loadGraph();
    assert.equal(active.entities.length, 1);
    assert.deepEqual(
      active.entities[0]?.observations.map((o) => o.text),
      ["Uses Cursor"],
    );
    assert.deepEqual(active.entities[0]?.properties, { role: "staff", team: "platform" });

    const db = new DatabaseSync(memoryPath(), { readOnly: true });
    try {
      const rows = db
        .prepare("SELECT id, content, valid_to, superseded_by FROM observations ORDER BY id ASC")
        .all() as {
        id: number;
        content: string;
        valid_to: string | null;
        superseded_by: number | null;
      }[];
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.content, "Uses VS Code");
      assert.ok(rows[0]?.valid_to);
      assert.equal(rows[0]?.superseded_by, rows[1]?.id);
      assert.equal(rows[1]?.content, "Uses Cursor");
      assert.equal(rows[1]?.valid_to, null);
    } finally {
      db.close();
    }
  });

  it("supports memory_query with FTS5, jsonb_extract properties, as_of time-travel, and cycle-safe BFS", () => {
    remember({
      entities: [
        {
          name: "api-gw",
          type: "component",
          scope: "project:acme/core",
          category: "decision",
          confidence: 0.9,
          properties: { runtime: "node24", tier: "edge" },
          observations: ["Routes gRPC traffic with zero runtime dependencies"],
        },
        {
          name: "auth-svc",
          type: "component",
          scope: "project:acme/core",
          properties: { runtime: "node24" },
          observations: ["Issues short-lived JWT tokens"],
        },
        {
          name: "audit-log",
          type: "component",
          scope: "project:acme/core",
          observations: ["Appends immutable audit events"],
        },
      ],
      relations: [
        { from: "api-gw", to: "auth-svc", type: "depends-on" },
        { from: "auth-svc", to: "audit-log", type: "depends-on" },
        { from: "audit-log", to: "api-gw", type: "depends-on" },
      ],
    });

    // FTS5 + jsonb_extract + select projection
    const ftsRes = queryGraph({
      where: {
        text: "gRPC",
        type: "component",
        properties: { runtime: "node24", tier: "edge" },
        min_confidence: 0.8,
      },
      select: ["name", "properties", "observations"],
    });
    assert.equal(ftsRes.count, 1);
    assert.equal(ftsRes.nodes[0]?.name, "api-gw");
    assert.deepEqual(ftsRes.nodes[0]?.properties, { runtime: "node24", tier: "edge" });
    assert.equal(ftsRes.nodes[0]?.scope, undefined);

    // Cycle-safe WITH RECURSIVE BFS traversal (api-gw -> auth-svc -> audit-log -> api-gw)
    const bfsRes = queryGraph({
      where: { text: "gRPC", properties: { tier: "edge" } },
      traverse: { relation: "depends-on", direction: "out", max_depth: 5 },
      select: ["name"],
    });
    assert.deepEqual(
      bfsRes.nodes.map((n) => [n.name, n.depth]),
      [
        ["api-gw", 0],
        ["auth-svc", 1],
        ["audit-log", 2],
      ],
    );

    // Temporal as_of time-travel across conflictKey superseding
    const db = new DatabaseSync(memoryPath());
    try {
      db.prepare("UPDATE observations SET valid_from = '2026-11-01T00:00:00.000Z'").run();
    } finally {
      db.close();
    }

    remember({
      entities: [
        {
          name: "api-gw",
          type: "component",
          scope: "project:acme/core",
          category: "decision",
          conflictKey: "transport",
          observations: ["Uses HTTP/2"],
        },
      ],
    });
    const db2 = new DatabaseSync(memoryPath());
    try {
      db2
        .prepare(
          "UPDATE observations SET valid_from = '2026-11-10T00:00:00.000Z', valid_to = '2026-11-20T00:00:00.000Z' WHERE content = 'Uses HTTP/2'",
        )
        .run();
      db2
        .prepare(
          "INSERT INTO observations (node_id, category, content, confidence, conflict_key, valid_from, valid_to, recorded_at) VALUES ((SELECT id FROM nodes WHERE name_key = 'api-gw'), 'decision', 'Uses HTTP/3', 1.0, 'transport', '2026-11-20T00:00:00.000Z', NULL, '2026-11-20T00:00:00.000Z')",
        )
        .run();
    } finally {
      db2.close();
    }

    const past = queryGraph({
      where: { type: "component", category: "decision", as_of: "2026-11-15" },
      select: ["name", "observations"],
    });
    const pastObs = ((past.nodes[0]?.observations as { text: string }[] | undefined) ?? []).map(
      (o) => o.text,
    );
    assert.ok(pastObs.includes("Uses HTTP/2"));
    assert.ok(!pastObs.includes("Uses HTTP/3"));

    const present = queryGraph({
      where: { type: "component", category: "decision" },
      select: ["name", "observations"],
    });
    const presentObs = (
      (present.nodes[0]?.observations as { text: string }[] | undefined) ?? []
    ).map((o) => o.text);
    assert.ok(!presentObs.includes("Uses HTTP/2"));
    assert.ok(presentObs.includes("Uses HTTP/3"));
  });

  it("exposes memory_query as read-tier and keeps FTS5 searchDb working", () => {
    const queryTool = memory.tools.find((t) => t.name === "memory_query");
    assert.equal(queryTool?.tier, "read");

    remember({
      entities: [
        { name: "vitest", type: "tool", observations: ["Fast unit test runner"] },
        { name: "node-sqlite", type: "tool", observations: ["Built-in SQLite driver"] },
      ],
    });
    const res = searchDb("SQLite", {}, 10);
    assert.deepEqual(
      res.entities.map((e) => e.name),
      ["node-sqlite"],
    );
  });

  it("filters generic user/stopword tokens on multi-term profile queries and excludes unrelated user-* dumps", async () => {
    remember({
      entities: [
        {
          name: "ui-theme-preference",
          type: "preference",
          scope: "user",
          observations: ["User prefers dark theme across editors"],
        },
        {
          name: "user-password-manager",
          type: "tool",
          scope: "user",
          observations: ["User stores vault items in Bitwarden CLI"],
        },
        {
          name: "lease-review-2026",
          type: "matter",
          scope: "user",
          observations: ["User reviewed commercial lease addendum"],
        },
        {
          name: "user-traits",
          type: "trait",
          scope: "user",
          observations: ["User prefers concise direct technical summaries"],
        },
        {
          name: "alex-profile",
          type: "person",
          scope: "user",
          observations: [
            "Independent systems researcher",
            "Affiliated with Example University Computer Science Lab",
          ],
        },
        {
          name: "example-labs",
          type: "organization",
          scope: "user",
          observations: ["Early-stage developer tools startup co-founded in 2025"],
        },
      ],
      relations: [{ from: "alex-profile", to: "example-labs", type: "co-founded" }],
    });

    const searchTool = memory.tools.find((t) => t.name === "memory_search");
    assert.ok(searchTool?.input);
    const validated = validate(searchTool.input, {
      scope: "user",
      query: "user affiliation university startup independent researcher",
    });
    assert.deepEqual(validated.errors, []);

    const res = (await searchTool.run(validated.value as never, {} as never)) as ReturnType<
      typeof searchDb
    >;
    assert.deepEqual(
      res.entities.map((e) => e.name),
      ["alex-profile", "example-labs"],
    );
    assert.ok(!res.entities.some((e) => e.name === "ui-theme-preference"));
    assert.ok(!res.entities.some((e) => e.name === "user-password-manager"));
    assert.ok(!res.entities.some((e) => e.name === "lease-review-2026"));

    // In-memory search helper applies the same informative-term filtering.
    const inMemory = search(
      loadGraph(),
      "user affiliation university startup independent researcher",
      { scope: "user" },
    );
    assert.deepEqual(
      inMemory.entities.map((e) => e.name),
      ["alex-profile", "example-labs"],
    );
  });

  it("falls back gracefully on single-word and generic-only queries", () => {
    remember({
      entities: [
        {
          name: "user-password-manager",
          type: "tool",
          scope: "user",
          observations: ["Uses Bitwarden CLI"],
        },
        {
          name: "ui-theme-preference",
          type: "preference",
          scope: "user",
          observations: ["Dark mode enabled"],
        },
      ],
    });

    const singleGeneric = searchDb("user", { scope: "user" });
    assert.deepEqual(
      singleGeneric.entities.map((e) => e.name),
      ["user-password-manager"],
    );

    const phraseGeneric = searchDb("the user", { scope: "user" });
    assert.deepEqual(
      phraseGeneric.entities.map((e) => e.name),
      ["user-password-manager"],
    );

    const singleSpecific = searchDb("Bitwarden", { scope: "user" });
    assert.deepEqual(
      singleSpecific.entities.map((e) => e.name),
      ["user-password-manager"],
    );
  });

  it("enforces compact default limit and caps per-entity observation previews", async () => {
    const manyObservations = Array.from({ length: 20 }, (_, i) =>
      i === 3
        ? "Affiliated with Example University Robotics Institute"
        : `Historical background note number ${i + 1}`,
    );
    remember({
      entities: Array.from({ length: 16 }, (_, idx) => ({
        name: `profile-item-${String(idx + 1).padStart(2, "0")}`,
        type: "person",
        scope: "user",
        observations:
          idx === 0
            ? manyObservations
            : [`Researcher profile entry ${idx + 1} at Example University`],
      })),
    });

    const searchTool = memory.tools.find((t) => t.name === "memory_search");
    assert.ok(searchTool?.input);

    // Default limit (10) and compact (true) bound both entity count and per-entity observations.
    const defaultValidated = validate(searchTool.input, {
      scope: "user",
      query: "university",
    });
    assert.deepEqual(defaultValidated.errors, []);
    const compactRes = (await searchTool.run(
      defaultValidated.value as never,
      {} as never,
    )) as ReturnType<typeof searchDb>;
    assert.equal(compactRes.entities.length, DEFAULT_SEARCH_LIMIT);
    assert.equal(compactRes.totalMatches, 16);

    const heavy = compactRes.entities.find((e) => e.name === "profile-item-01");
    assert.ok(heavy);
    assert.equal(heavy.observations.length, COMPACT_OBSERVATION_LIMIT);
    assert.equal(heavy.totalObservations, 20);
    assert.ok(
      heavy.observations.some((o) =>
        o.text.includes("Affiliated with Example University Robotics Institute"),
      ),
      "compact preview must retain the query-matching observation",
    );

    // Explicit compact=false and higher limit return full observations and more entities.
    const fullValidated = validate(searchTool.input, {
      scope: "user",
      query: "university",
      limit: 20,
      compact: false,
    });
    assert.deepEqual(fullValidated.errors, []);
    const fullRes = (await searchTool.run(fullValidated.value as never, {} as never)) as ReturnType<
      typeof searchDb
    >;
    assert.equal(fullRes.entities.length, 16);
    assert.equal(fullRes.totalMatches, undefined);
    const fullHeavy = fullRes.entities.find((e) => e.name === "profile-item-01");
    assert.equal(fullHeavy?.observations.length, 20);
    assert.equal(fullHeavy?.totalObservations, undefined);
  });
});
