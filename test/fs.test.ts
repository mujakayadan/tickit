import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  type BrowseTreeResult,
  browseTree,
  DEFAULT_TREE_MAX_CHARS,
  enrichDirectory,
  enrichPending,
  getStatus,
  getTree,
  isDefaultSkip,
  isSecretFile,
  openDb,
  scanTree,
  searchNodes,
  setLabel,
} from "../plugins/ops-fs/index.ts";
import { callTool, createHandler } from "../plugins/ops-fs/lib/core/mcp-server.ts";
import fsProvider from "../plugins/ops-fs/provider.ts";

let tempDir: string;
let dbPath: string;
let workspaceDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "ops-fs-test-"));
  dbPath = join(tempDir, "index.sqlite");
  workspaceDir = join(tempDir, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("ops-fs secret safety and skip rules", () => {
  it("identifies secret files by pattern", () => {
    for (const name of [
      ".env",
      ".env.local",
      ".env.production",
      "keystore.jks",
      "server.pem",
      "private.key",
      "db_password.txt",
      "my-PASSWORD-backup.json",
      "id_rsa",
    ]) {
      assert.equal(isSecretFile(name), true, name);
    }
    for (const name of ["README.md", "package.json", "pyproject.toml", "index.ts"]) {
      assert.equal(isSecretFile(name), false, name);
    }
  });

  it("identifies default skip/noise directories", () => {
    assert.equal(isDefaultSkip("C:\\repo\\node_modules", "node_modules"), true);
    assert.equal(isDefaultSkip("C:\\repo\\.git", ".git"), true);
    assert.equal(isDefaultSkip("C:\\repo\\.venv", ".venv"), true);
    assert.equal(isDefaultSkip("C:\\$RECYCLE.BIN", "$RECYCLE.BIN"), true);
    assert.equal(isDefaultSkip("C:\\Windows\\System32", "System32"), true);
    assert.equal(isDefaultSkip("X:\\Temp", "Temp"), true);
    assert.equal(isDefaultSkip("X:\\Temp\\work", "work"), false);
    assert.equal(isDefaultSkip("/tmp", "tmp"), true);
    assert.equal(isDefaultSkip("/tmp/ops-fs-test/workspace", "workspace"), false);
    assert.equal(isDefaultSkip("/proc/1", "1"), true);
    assert.equal(isDefaultSkip("C:\\Projects\\my-app", "my-app"), false);
  });
});

describe("ops-fs scanning, labeling, and pruning", () => {
  it("stops traversal at skip nodes and auto-detects projects", () => {
    const appDir = join(workspaceDir, "my-app");
    const srcDir = join(appDir, "src");
    const nmDir = join(appDir, "node_modules", "pkg");
    const gitDir = join(appDir, ".git", "objects");
    mkdirSync(srcDir, { recursive: true });
    mkdirSync(nmDir, { recursive: true });
    mkdirSync(gitDir, { recursive: true });

    writeFileSync(join(appDir, "package.json"), '{"name":"my-app","version":"1.0.0"}');
    writeFileSync(join(srcDir, "index.ts"), "export const x = 1;\n");
    writeFileSync(join(nmDir, "index.js"), "module.exports = {};\n");
    writeFileSync(join(gitDir, "pack"), "binary");
    writeFileSync(join(appDir, ".env.local"), "API_KEY=super_secret_value\n");

    const db = openDb(dbPath);
    try {
      setLabel(db, workspaceDir, "root");
      const stats = scanTree(db);

      assert.equal(stats.skippedDirs, 2); // node_modules and .git
      assert.equal(stats.unreadableDirs, 0);

      // Children inside node_modules and .git must NOT be indexed
      assert.equal(searchNodes(db, { query: "objects" }).length, 0);
      assert.equal(searchNodes(db, { query: "pkg" }).length, 0);

      // my-app is auto-labeled as project, workspaceDir remains root
      const projects = searchNodes(db, { label: "project" });
      assert.equal(projects.length, 1);
      assert.equal(projects[0]?.name, "my-app");

      const status = getStatus(db, dbPath);
      assert.equal(status.roots, 1);
      assert.equal(status.projects, 1);
      assert.equal(status.skipped, 2);

      // .env.local exists as a file node, never with secret content
      const envHits = searchNodes(db, { query: "env" });
      assert.equal(envHits.length, 1);
      assert.equal(envHits[0]?.summary, null);
    } finally {
      db.close();
    }
  });

  it("performs incremental mtime/size scanning and removes deleted entries", () => {
    const proj = join(workspaceDir, "proj");
    mkdirSync(proj, { recursive: true });
    const fileA = join(proj, "a.ts");
    const fileB = join(proj, "b.ts");
    writeFileSync(fileA, "const a = 1;\n");
    writeFileSync(fileB, "const b = 2;\n");

    const db = openDb(dbPath);
    try {
      setLabel(db, workspaceDir, "root");
      const first = scanTree(db);
      assert.equal(first.added, 3); // proj, a.ts, b.ts (workspaceDir already added by setLabel)

      const second = scanTree(db);
      assert.equal(second.added, 0);
      assert.equal(second.updated, 0);
      assert.equal(second.unchanged, 4);

      // Modify fileA and delete fileB
      writeFileSync(fileA, "const a = 12345;\n");
      const future = new Date(Date.now() + 5000);
      utimesSync(fileA, future, future);
      rmSync(fileB);

      const third = scanTree(db);
      assert.equal(third.updated, 2); // proj dir mtime (due to rmSync) + a.ts
      assert.equal(third.removed, 1);
      assert.equal(searchNodes(db, { query: "b.ts" }).length, 0);
    } finally {
      db.close();
    }
  });

  it("supports noise alias for skip, prunes descendants, and preserves user labels", () => {
    const sub = join(workspaceDir, "noisy");
    const deep = join(sub, "nested");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "data.txt"), "hello");

    const db = openDb(dbPath);
    try {
      setLabel(db, workspaceDir, "root");
      scanTree(db);
      assert.equal(searchNodes(db, { query: "data.txt" }).length, 1);

      const res = setLabel(db, sub, "noise");
      assert.equal(res.label, "skip");
      assert.equal(res.pruned, 2); // nested dir + data.txt
      assert.equal(searchNodes(db, { query: "data.txt" }).length, 0);

      // Re-scanning preserves user skip label and does not re-index nested
      scanTree(db);
      assert.equal(searchNodes(db, { query: "data.txt" }).length, 0);

      // Clearing reverts to auto
      const cleared = setLabel(db, sub, "clear");
      assert.equal(cleared.label, null);
    } finally {
      db.close();
    }
  });

  it("scans explicit roots under tmpdir without skipping them unless labeled skip", () => {
    const proj = join(workspaceDir, "tmp-proj");
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, "package.json"), '{"name":"tmp-proj"}');

    const db = openDb(dbPath);
    try {
      const stats = scanTree(db, { roots: [workspaceDir] });
      assert.equal(stats.skippedDirs, 0);
      const projects = searchNodes(db, { label: "project" });
      assert.equal(projects.length, 1);
      assert.equal(projects[0]?.name, "tmp-proj");
    } finally {
      db.close();
    }
  });
});

describe("ops-fs lazy enrichment and FTS5 search", () => {
  it("lazily enriches package.json, pyproject.toml, and README.md and caches results", async () => {
    const nodeProj = join(workspaceDir, "node-svc");
    const pyProj = join(workspaceDir, "py-svc");
    mkdirSync(nodeProj, { recursive: true });
    mkdirSync(pyProj, { recursive: true });

    writeFileSync(
      join(nodeProj, "package.json"),
      JSON.stringify({
        name: "billing-service",
        version: "2.1.0",
        description: "Handles invoice generation and webhooks",
      }),
    );
    writeFileSync(
      join(nodeProj, "README.md"),
      "# Billing Service\n\nProcesses recurring subscriptions.\n",
    );
    writeFileSync(
      join(pyProj, "pyproject.toml"),
      '[project]\nname = "etl-worker"\nversion = "0.4.0"\ndescription = "Nightly warehouse loader"\n',
    );

    const db = openDb(dbPath);
    try {
      setLabel(db, workspaceDir, "root");
      scanTree(db);

      const enriched = await enrichPending(db, { limit: 10 });
      assert.equal(enriched.length, 3); // workspaceDir (root) + 2 projects

      // Cached on subsequent call
      const cached = await enrichDirectory(db, nodeProj);
      assert.equal(cached.cached, true);
      assert.match(cached.summary ?? "", /billing-service@2\.1\.0/);
      assert.match(cached.summary ?? "", /invoice generation/);

      // FTS5 finds projects by enriched summary
      const hits = searchNodes(db, { query: "warehouse", label: "project" });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.name, "py-svc");

      // Tree browsing
      const tree = getTree(db, { depth: 2 });
      assert.equal(tree.length, 1);
      assert.equal(tree[0]?.children?.length, 2);
    } finally {
      db.close();
    }
  });

  it("redacts secrets if accidentally present in package.json description", async () => {
    const proj = join(workspaceDir, "leaky-proj");
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      join(proj, "package.json"),
      JSON.stringify({
        name: "leaky",
        description: "Uses token ghp_1234567890abcdef1234567890abcdef1234",
      }),
    );

    const db = openDb(dbPath);
    try {
      const res = await enrichDirectory(db, proj);
      assert.ok(!JSON.stringify(res).includes("ghp_1234567890"));
      assert.match(res.summary ?? "", /redacted/i);
    } finally {
      db.close();
    }
  });

  it("supports manual summary and tags annotation on folders without README/package.json", async () => {
    const courseDir = join(workspaceDir, "cs410-spring");
    mkdirSync(courseDir, { recursive: true });
    writeFileSync(join(courseDir, "lecture1.pdf"), "pdf-placeholder");

    const db = openDb(dbPath);
    try {
      const res = await enrichDirectory(db, courseDir, {
        summary: "Distributed Systems course notes and homework",
        tags: ["coursework", "distributed-systems", "coursework"],
      });
      assert.equal(res.cached, false);
      assert.match(res.summary ?? "", /Distributed Systems course notes/);
      assert.match(res.summary ?? "", /\[tags: coursework, distributed-systems\]/);
      assert.deepEqual(res.meta?.tags, ["coursework", "distributed-systems"]);
      assert.equal(res.meta?.manual, true);

      const hits = searchNodes(db, { query: "distributed-systems" });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.name, "cs410-spring");
    } finally {
      db.close();
    }
  });

  it("supports semantic enrichment while excluding secret files and redacting secrets", async () => {
    const notesDir = join(workspaceDir, "research-notes");
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(join(notesDir, "syllabus.md"), "# Compilers\n\nParsing and SSA optimization.\n");
    writeFileSync(
      join(notesDir, ".env.local"),
      "SECRET_TOKEN=ghp_1234567890abcdef1234567890abcdef1234\n",
    );
    writeFileSync(
      join(notesDir, "notes.txt"),
      "Leak check: ghp_1234567890abcdef1234567890abcdef1234\n",
    );

    const seenContents: string[] = [];
    const db = openDb(dbPath);
    try {
      const res = await enrichDirectory(db, notesDir, {
        semantic: true,
        enrichOpts: {
          cacheDir: join(tempDir, "enrich-cache"),
          backend: {
            kind: "none",
            isAvailable: () => true,
            async enrich(items) {
              for (const item of items) seenContents.push(item.content);
              return Object.fromEntries(
                items.map((item) => [
                  item.id,
                  {
                    summary: "Compiler design notes covering parsing and SSA.",
                    tags: ["compilers", "ssa"],
                  },
                ]),
              );
            },
          },
        },
      });

      assert.equal(seenContents.length, 1);
      assert.ok(!seenContents[0]?.includes(".env.local"));
      assert.ok(!seenContents[0]?.includes("ghp_1234567890"));
      assert.match(res.summary ?? "", /Compiler design notes/);
      assert.deepEqual(res.meta?.tags, ["compilers", "ssa"]);
      assert.equal((res.meta?.semantic as { backend?: string } | undefined)?.backend, "none");
    } finally {
      db.close();
    }
  });
});

describe("ops-fs provider contract", () => {
  it("exposes only read-tier tools", () => {
    assert.equal(fsProvider.id, "fs");
    assert.ok(fsProvider.tools.length >= 6);
    assert.ok(fsProvider.tools.every((t) => t.tier === "read"));
  });

  it("auto-refreshes newly created category directories like videos/ in fs_tree without manual fs_scan", async () => {
    const prevDb = process.env.OPS_FS_DB;
    process.env.OPS_FS_DB = dbPath;
    try {
      const appDir = join(workspaceDir, "existing-app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, "package.json"), '{"name":"existing-app"}');

      const db = openDb(dbPath);
      try {
        setLabel(db, workspaceDir, "root");
        scanTree(db);
      } finally {
        db.close();
      }

      // Create a new top-level category directory `videos/` (with a nested folder) and a noisy `node_modules/` folder AFTER fs_scan.
      const videosDir = join(workspaceDir, "videos");
      const launchClipDir = join(videosDir, "launch-demo");
      const noisyDir = join(workspaceDir, "node_modules", "left-pad");
      mkdirSync(launchClipDir, { recursive: true });
      mkdirSync(noisyDir, { recursive: true });

      const first = (await callTool(fsProvider, fsProvider.tools, "fs_tree", {
        path: workspaceDir,
        depth: 2,
      })) as BrowseTreeResult;

      assert.equal(first.refreshed, true);
      assert.ok(first.indexedAt && !Number.isNaN(Date.parse(first.indexedAt)));
      const topChildren = first.tree[0]?.children ?? [];
      const videosEntry = topChildren.find((c) => c.name === "videos");
      assert.ok(videosEntry, "expected newly created videos/ folder in fs_tree");
      assert.equal(videosEntry.kind, "dir");
      assert.ok(
        videosEntry.children?.some((c) => c.name === "launch-demo"),
        "expected nested launch-demo/ inside newly created videos/ folder",
      );

      const skipEntry = topChildren.find((c) => c.name === "node_modules");
      assert.equal(skipEntry?.label, "skip");
      assert.equal(skipEntry?.children, undefined);

      // Subsequent call with no on-disk drift reports refreshed=false.
      const second = (await callTool(fsProvider, fsProvider.tools, "fs_tree", {
        path: workspaceDir,
        depth: 2,
      })) as BrowseTreeResult;
      assert.equal(second.refreshed, false);
      assert.equal(second.indexedAt, first.indexedAt);

      // Deleting a top-level folder on disk is also reflected on the next fs_tree call.
      rmSync(appDir, { recursive: true, force: true });
      const third = (await callTool(fsProvider, fsProvider.tools, "fs_tree", {
        path: workspaceDir,
        depth: 2,
      })) as BrowseTreeResult;
      assert.equal(third.refreshed, true);
      assert.equal(
        third.tree[0]?.children?.some((c) => c.name === "existing-app"),
        false,
      );
    } finally {
      if (prevDb === undefined) delete process.env.OPS_FS_DB;
      else process.env.OPS_FS_DB = prevDb;
    }
  });

  it("paginates large depth-2+ trees within the JSON character budget without mid-JSON clipping", async () => {
    const prevDb = process.env.OPS_FS_DB;
    process.env.OPS_FS_DB = dbPath;
    try {
      const db = openDb(dbPath);
      try {
        setLabel(db, workspaceDir, "root");
        const longNote =
          "Comprehensive service workspace containing API handlers, background workers, and integration fixtures for continuous delivery verification.";
        for (let i = 0; i < 110; i++) {
          const slug = `project-${String(i).padStart(3, "0")}`;
          const projDir = join(workspaceDir, slug);
          mkdirSync(projDir, { recursive: true });
          writeFileSync(
            join(projDir, "package.json"),
            JSON.stringify({ name: slug, version: "1.0.0", description: longNote }),
          );
          writeFileSync(join(projDir, "index.ts"), "export const ok = true;\n");
        }
        scanTree(db);
        await enrichPending(db, { limit: 100 });
        await enrichPending(db, { limit: 100 });

        // Direct browseTree check with default 45k budget
        const directPage = browseTree(db, {
          path: workspaceDir,
          depth: 2,
          maxEntries: 300,
        });
        assert.equal(directPage.truncated, true);
        assert.ok(typeof directPage.nextOffset === "number" && directPage.nextOffset > 0);
        assert.ok(JSON.stringify(directPage, null, 2).length <= DEFAULT_TREE_MAX_CHARS);
      } finally {
        db.close();
      }

      // Exercise the full MCP JSON-RPC handler (including 60k output render() cap) across all pages.
      const handle = createHandler(fsProvider, "read");
      let offset = 0;
      let pages = 0;
      let totalReturned = 0;
      let expectedTotal = 0;

      const seenTopFolders = new Set<string>();

      while (true) {
        const reply = await handle({
          jsonrpc: "2.0",
          id: pages + 1,
          method: "tools/call",
          params: {
            name: "fs_tree",
            arguments: {
              path: workspaceDir,
              depth: 2,
              maxEntries: 300,
              offset,
            },
          },
        });
        assert.ok(reply && "result" in reply);
        const resultObj = reply.result as {
          isError?: boolean;
          content?: { type: string; text: string }[];
        };
        assert.notEqual(resultObj.isError, true);
        const text = resultObj.content?.[0]?.text ?? "";
        assert.ok(
          text.length <= DEFAULT_TREE_MAX_CHARS,
          `expected page ${pages + 1} length ${text.length} <= ${DEFAULT_TREE_MAX_CHARS}`,
        );

        // Must always be valid, unclipped JSON!
        const parsed = JSON.parse(text) as BrowseTreeResult;
        for (const child of parsed.tree[0]?.children ?? []) {
          seenTopFolders.add(child.name);
        }
        if (pages === 0) {
          expectedTotal = parsed.totalEntries;
          assert.equal(parsed.truncated, true);
          assert.ok((parsed.tree[0]?.children?.length ?? 0) >= 100);
        }
        assert.equal(parsed.totalEntries, expectedTotal);
        assert.equal(parsed.offset, offset);
        assert.ok(parsed.returnedEntries > 0);
        totalReturned += parsed.returnedEntries;
        pages++;

        if (!parsed.truncated) {
          assert.equal(parsed.nextOffset, null);
          break;
        }
        assert.equal(parsed.nextOffset, offset + parsed.returnedEntries);
        offset = parsed.nextOffset;
        assert.ok(pages < 25, "pagination exceeded expected page count");
      }

      assert.ok(pages >= 2, "expected large depth-2 tree to span multiple bounded JSON pages");
      assert.equal(seenTopFolders.size, 110);
      assert.equal(totalReturned, expectedTotal);
    } finally {
      if (prevDb === undefined) delete process.env.OPS_FS_DB;
      else process.env.OPS_FS_DB = prevDb;
    }
  });
});
