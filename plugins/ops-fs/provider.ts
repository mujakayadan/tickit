import {
  browseTree,
  DEFAULT_MAX_DEPTH,
  enrichDirectory,
  enrichPending,
  type FolderLabel,
  fsDbPath,
  getStatus,
  type LabelInput,
  listRoots,
  openDb,
  scanTree,
  searchNodes,
  setLabel,
} from "./index.ts";
import { absPath, checkPath } from "./lib/core/paths.ts";
import { bool, int, list, obj, oneOf, str, ToolError, tool } from "./lib/core/schema-helpers.ts";
import type { Provider } from "./lib/core/types.ts";

const LABELS = ["root", "project", "skip", "noise", "clear"] as const;
const FILTER_LABELS = ["root", "project", "skip"] as const;
const KINDS = ["dir", "file"] as const;

async function withDb<T>(fn: (db: ReturnType<typeof openDb>) => Promise<T> | T): Promise<T> {
  const db = openDb();
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

const tools = [
  tool({
    name: "fs_status",
    title: "Filesystem index status",
    tier: "read",
    description:
      "Show where the local SQLite + FTS5 filesystem index lives, node counts (dirs, files, roots, projects, skipped, enriched), and registered root folders.",
    run: () => withDb((db) => getStatus(db, fsDbPath())),
  }),
  tool({
    name: "fs_roots",
    title: "List root folders",
    tier: "read",
    description: "List all directories labeled as 'root' in the local filesystem index.",
    run: () => withDb((db) => ({ roots: listRoots(db) })),
  }),
  tool({
    name: "fs_label",
    title: "Label folder",
    tier: "read",
    description:
      "Set or clear a directory's three-state label: 'root' (scan root), 'project' (project folder), 'skip' or 'noise' (stop traversal and prune descendants), or 'clear' (revert to auto).",
    input: obj(
      {
        path: absPath("Absolute path to the directory."),
        label: oneOf(LABELS, "Label to assign: root, project, skip, noise, or clear."),
      },
      ["path", "label"],
    ),
    run: (a, { provider }) => {
      const safe = checkPath(a.path, provider.scope.allowedRoots, "fs");
      return withDb((db) => setLabel(db, safe, a.label as LabelInput));
    },
  }),
  tool({
    name: "fs_scan",
    title: "Scan filesystem tree",
    tier: "read",
    description:
      "Incrementally scan directories using mtime/size, stopping at 'skip'/'noise' nodes (System32, node_modules, .git, .venv, $RECYCLE.BIN, Temp, /tmp, etc.) and auto-detecting project folders. Scans all registered 'root' folders when paths is omitted.",
    input: obj({
      paths: list(absPath("Absolute directory path to scan."), "Directories to scan.", {
        minItems: 1,
        maxItems: 20,
      }),
      maxDepth: int("Maximum traversal depth.", {
        minimum: 1,
        maximum: 30,
        default: DEFAULT_MAX_DEPTH,
      }),
      force: bool("Re-scan all entries even when mtime/size match."),
    }),
    run: (a, { provider }) => {
      const roots = a.paths?.map((p) => checkPath(p, provider.scope.allowedRoots, "fs"));
      return withDb((db) =>
        scanTree(db, {
          ...(roots ? { roots } : {}),
          ...(a.maxDepth !== undefined ? { maxDepth: a.maxDepth } : {}),
          ...(a.force !== undefined ? { force: a.force } : {}),
        }),
      );
    },
  }),
  tool({
    name: "fs_search",
    title: "Search filesystem index",
    tier: "read",
    description:
      "Full-text search (FTS5) over indexed paths, names, labels, and enriched metadata summaries. An empty query lists matching nodes by filter.",
    input: obj({
      query: str("Search terms.", { maxLength: 200 }),
      label: oneOf(FILTER_LABELS, "Filter by folder label."),
      kind: oneOf(KINDS, "Filter by node kind (dir or file)."),
      ext: str("Filter by file extension (e.g. '.ts' or 'md').", { maxLength: 20 }),
      underPath: absPath("Restrict results to descendants of this directory."),
      limit: int("Maximum results to return.", { minimum: 1, maximum: 100, default: 25 }),
    }),
    run: (a, { provider }) => {
      const underPath = a.underPath
        ? checkPath(a.underPath, provider.scope.allowedRoots, "fs")
        : undefined;
      return withDb((db) => ({
        results: searchNodes(db, {
          ...(a.query !== undefined ? { query: a.query } : {}),
          ...(a.label !== undefined ? { label: a.label as FolderLabel } : {}),
          ...(a.kind !== undefined ? { kind: a.kind } : {}),
          ...(a.ext !== undefined ? { ext: a.ext } : {}),
          ...(underPath !== undefined ? { underPath } : {}),
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
        }),
      }));
    },
  }),
  tool({
    name: "fs_tree",
    title: "Browse indexed tree",
    tier: "read",
    description:
      "Return the indexed directory tree from a given path (or from all registered 'root' folders) up to the requested depth, refreshing stale top-level entries on disk and paginating large responses within a safe JSON character budget.",
    input: obj({
      path: absPath("Absolute directory path to start from."),
      depth: int("Tree depth to return.", { minimum: 0, maximum: 5, default: 2 }),
      maxEntries: int("Maximum total child entries to include per page.", {
        minimum: 1,
        maximum: 300,
        default: 100,
      }),
      offset: int("Zero-based child entry offset for pagination.", {
        minimum: 0,
        default: 0,
      }),
    }),
    run: (a, { provider }) => {
      const target = a.path ? checkPath(a.path, provider.scope.allowedRoots, "fs") : undefined;
      return withDb((db) =>
        browseTree(db, {
          ...(target !== undefined ? { path: target } : {}),
          ...(a.depth !== undefined ? { depth: a.depth } : {}),
          ...(a.maxEntries !== undefined ? { maxEntries: a.maxEntries } : {}),
          ...(a.offset !== undefined ? { offset: a.offset } : {}),
        }),
      );
    },
  }),
  tool({
    name: "fs_enrich",
    title: "Enrich folder metadata",
    tier: "read",
    description:
      "Lazily extract safe metadata from README, package.json, and pyproject.toml for a specific folder or a batch of unenriched project/root folders, or attach manual summary/tags or semantic enrichment (via packages/core/enrich). Never reads secret files (.env*, *.jks, *.pem, *.key, *password*).",
    input: obj({
      path: absPath("Absolute path to a specific directory to enrich."),
      limit: int("Maximum unenriched project/root directories to enrich when path is omitted.", {
        minimum: 1,
        maximum: 100,
        default: 20,
      }),
      force: bool("Re-read metadata even if already enriched."),
      summary: str(
        "Optional manual summary annotation for path (for personal/course folders without README/package.json).",
        { maxLength: 500 },
      ),
      tags: list(str("Tag keyword.", { maxLength: 60 }), "Optional manual tags for path.", {
        maxItems: 20,
      }),
      semantic: bool(
        "Run semantic enrichment over safe metadata, filenames, and excerpts (respecting secret redaction).",
      ),
    }),
    run: async (a, { provider }) => {
      if ((a.summary !== undefined || a.tags !== undefined) && !a.path) {
        throw new ToolError("summary and tags require path to be specified");
      }
      if (a.path) {
        const safe = checkPath(a.path, provider.scope.allowedRoots, "fs");
        return withDb((db) =>
          enrichDirectory(db, safe, {
            force: a.force === true,
            ...(a.summary !== undefined ? { summary: a.summary } : {}),
            ...(a.tags !== undefined ? { tags: a.tags } : {}),
            ...(a.semantic !== undefined ? { semantic: a.semantic } : {}),
          }),
        );
      }
      return withDb(async (db) => ({
        enriched: await enrichPending(db, {
          ...(a.limit !== undefined ? { limit: a.limit } : {}),
          ...(a.force !== undefined ? { force: a.force } : {}),
          ...(a.semantic !== undefined ? { semantic: a.semantic } : {}),
        }),
      }));
    },
  }),
];

const provider: Provider = {
  id: "fs",
  displayName: "Filesystem",
  version: "1.0.0",
  bin: "node",
  onboarding: {
    status: "fs_status",
    skill: "fs",
  },
  instructions: {
    read: "Read-only local filesystem tree index (SQLite + FTS5 under ~/.ops/fs/index.sqlite). Tracks root, project, and skip/noise folders, scans incrementally by mtime/size, lazily enriches README/package.json/pyproject.toml metadata, and never reads secret files.",
  },
  tools,
};

export default provider;
