import {
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { opsHome } from "./lib/core/config.ts";
import { type EnrichBatchOptions, type EnrichItem, enrichBatch } from "./lib/core/enrich.ts";
import { findSecrets } from "./lib/core/redact.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";

export type NodeKind = "dir" | "file";
export type FolderLabel = "skip" | "root" | "project";
export type LabelSource = "auto" | "user";
export type LabelInput = FolderLabel | "noise" | "clear";

export interface FsNode {
  id: number;
  path: string;
  parent_path: string | null;
  name: string;
  kind: NodeKind;
  label: FolderLabel | null;
  label_source: LabelSource | null;
  mtime_ms: number;
  size: number;
  ext: string;
  scanned_at: number;
  enriched_at: number | null;
  summary: string | null;
  meta_json: string | null;
}

export interface ScanStats {
  roots: string[];
  scannedDirs: number;
  scannedFiles: number;
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  skippedDirs: number;
  unreadableDirs: number;
  durationMs: number;
}

export interface EnrichResult {
  path: string;
  cached: boolean;
  summary: string | null;
  meta: Record<string, unknown> | null;
}

export interface EnrichOptions {
  force?: boolean;
  summary?: string;
  tags?: string[];
  semantic?: boolean;
  enrichOpts?: EnrichBatchOptions;
}

export interface FsStatus {
  dbPath: string;
  totalNodes: number;
  dirs: number;
  files: number;
  roots: number;
  projects: number;
  skipped: number;
  enriched: number;
  rootPaths: string[];
}

export const DEFAULT_MAX_DEPTH = 12;

const DEFAULT_SKIP_NAMES = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  "$recycle.bin",
  "system volume information",
  "windows",
  "system32",
  "syswow64",
  "winsxs",
  "programdata",
  "recovery",
  "perflogs",
  ".cache",
  ".npm",
  ".pnpm-store",
  ".yarn",
  ".cargo",
  ".rustup",
  ".gradle",
  ".m2",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  "coverage",
  ".nyc_output",
  ".ds_store",
  "thumbs.db",
]);

const DEFAULT_SKIP_PATH_PATTERNS = [
  /^[a-z]:\\temp$/i,
  /^[a-z]:\\windows(?:\\|$)/i,
  /^\/tmp$/,
  /^\/(?:proc|sys|dev)(?:\/|$)/,
];

const PROJECT_MARKERS = new Set([
  ".git",
  "package.json",
  "pyproject.toml",
  "cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "cmakelists.txt",
  "makefile",
  "composer.json",
  "gemfile",
  "mix.exs",
]);

const SECRET_FILE_PATTERNS = [
  /^\.env(?:\.|$)/i,
  /\.(?:jks|pem|key|p12|pfx|crt|cer|kdbx)$/i,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i,
  /password/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|\.htpasswd|secrets?\..*|credentials?\..*)$/i,
];

export function fsDbPath(): string {
  return process.env.OPS_FS_DB || join(opsHome(), "fs", "index.sqlite");
}

export function normalizePath(rawPath: string): string {
  return resolve(rawPath);
}

export function parentOf(nodePath: string): string | null {
  const parent = dirname(nodePath);
  return parent === nodePath ? null : parent;
}

export function nameOf(nodePath: string): string {
  return basename(nodePath) || nodePath;
}

export function normalizeLabel(label: "skip" | "noise" | "root" | "project"): FolderLabel {
  return label === "noise" ? "skip" : label;
}

export function isDefaultSkip(dirPath: string, name: string): boolean {
  if (DEFAULT_SKIP_NAMES.has(name.toLowerCase())) return true;
  return DEFAULT_SKIP_PATH_PATTERNS.some((re) => re.test(dirPath));
}

export function isSecretFile(fileName: string): boolean {
  const base = basename(fileName);
  return SECRET_FILE_PATTERNS.some((re) => re.test(base));
}

function isProjectMarker(entryName: string): boolean {
  const lower = entryName.toLowerCase();
  return PROJECT_MARKERS.has(lower) || lower.endsWith(".sln") || lower.endsWith(".csproj");
}

function descendantPrefix(dirPath: string): string {
  const sep = dirPath.includes("\\") ? "\\" : "/";
  return dirPath.endsWith(sep) ? dirPath : `${dirPath}${sep}`;
}

export function openDb(dbPath = fsDbPath()): DatabaseSync {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS nodes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT NOT NULL UNIQUE,
      parent_path TEXT,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('dir', 'file')),
      label TEXT CHECK(label IN ('skip', 'root', 'project') OR label IS NULL),
      label_source TEXT CHECK(label_source IN ('auto', 'user') OR label_source IS NULL),
      mtime_ms REAL NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      ext TEXT NOT NULL DEFAULT '',
      scanned_at INTEGER NOT NULL,
      enriched_at INTEGER,
      summary TEXT,
      meta_json TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parent_path);
    CREATE INDEX IF NOT EXISTS idx_nodes_label ON nodes(label);
    CREATE INDEX IF NOT EXISTS idx_nodes_name ON nodes(name);

    CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5(
      path,
      name,
      label,
      summary,
      content='nodes',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
      INSERT INTO nodes_fts(rowid, path, name, label, summary)
      VALUES (new.id, new.path, new.name, COALESCE(new.label, ''), COALESCE(new.summary, ''));
    END;

    CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
      INSERT INTO nodes_fts(nodes_fts, rowid, path, name, label, summary)
      VALUES ('delete', old.id, old.path, old.name, COALESCE(old.label, ''), COALESCE(old.summary, ''));
    END;

    CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE ON nodes BEGIN
      INSERT INTO nodes_fts(nodes_fts, rowid, path, name, label, summary)
      VALUES ('delete', old.id, old.path, old.name, COALESCE(old.label, ''), COALESCE(old.summary, ''));
      INSERT INTO nodes_fts(rowid, path, name, label, summary)
      VALUES (new.id, new.path, new.name, COALESCE(new.label, ''), COALESCE(new.summary, ''));
    END;
  `);
  return db;
}

function getNode(db: DatabaseSync, nodePath: string): FsNode | undefined {
  return db.prepare("SELECT * FROM nodes WHERE path = ?").get(nodePath) as FsNode | undefined;
}

function deleteDescendants(db: DatabaseSync, dirPath: string): number {
  const prefix = descendantPrefix(dirPath);
  const res = db
    .prepare("DELETE FROM nodes WHERE substr(path, 1, ?) = ?")
    .run(prefix.length, prefix);
  return Number(res.changes);
}

function deleteNodeAndDescendants(db: DatabaseSync, nodePath: string): number {
  const desc = deleteDescendants(db, nodePath);
  const self = db.prepare("DELETE FROM nodes WHERE path = ?").run(nodePath);
  return desc + Number(self.changes);
}

export function setLabel(
  db: DatabaseSync,
  rawPath: string,
  labelInput: LabelInput,
): { path: string; label: FolderLabel | null; pruned: number } {
  const target = normalizePath(rawPath);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(target);
  } catch {
    throw new ToolError(`path does not exist: ${target}`);
  }
  if (!stat.isDirectory()) {
    throw new ToolError(`only directories can be labeled: ${target}`);
  }

  const now = Date.now();
  const existing = getNode(db, target);

  if (labelInput === "clear") {
    const autoLabel: FolderLabel | null = isDefaultSkip(target, nameOf(target)) ? "skip" : null;
    if (existing) {
      db.prepare("UPDATE nodes SET label = ?, label_source = ? WHERE path = ?").run(
        autoLabel,
        autoLabel ? "auto" : null,
        target,
      );
    }
    return { path: target, label: autoLabel, pruned: 0 };
  }

  const label = normalizeLabel(labelInput);
  if (existing) {
    db.prepare("UPDATE nodes SET label = ?, label_source = 'user' WHERE path = ?").run(
      label,
      target,
    );
  } else {
    db.prepare(
      `INSERT INTO nodes (path, parent_path, name, kind, label, label_source, mtime_ms, size, ext, scanned_at)
       VALUES (?, ?, ?, 'dir', ?, 'user', ?, 0, '', ?)`,
    ).run(target, parentOf(target), nameOf(target), label, stat.mtimeMs, now);
  }

  let pruned = 0;
  if (label === "skip") {
    pruned = deleteDescendants(db, target);
  }

  return { path: target, label, pruned };
}

export function listRoots(db: DatabaseSync): FsNode[] {
  return db
    .prepare("SELECT * FROM nodes WHERE kind = 'dir' AND label = 'root' ORDER BY path ASC")
    .all() as unknown as FsNode[];
}

export function getStatus(db: DatabaseSync, dbPath = fsDbPath()): FsStatus {
  const counts = db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN kind = 'dir' THEN 1 ELSE 0 END), 0) AS dirs,
        COALESCE(SUM(CASE WHEN kind = 'file' THEN 1 ELSE 0 END), 0) AS files,
        COALESCE(SUM(CASE WHEN label = 'root' THEN 1 ELSE 0 END), 0) AS roots,
        COALESCE(SUM(CASE WHEN label = 'project' THEN 1 ELSE 0 END), 0) AS projects,
        COALESCE(SUM(CASE WHEN label = 'skip' THEN 1 ELSE 0 END), 0) AS skipped,
        COALESCE(SUM(CASE WHEN enriched_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS enriched
       FROM nodes`,
    )
    .get() as Record<string, number>;
  const rootPaths = listRoots(db).map((r) => r.path);
  return {
    dbPath,
    totalNodes: counts.total ?? 0,
    dirs: counts.dirs ?? 0,
    files: counts.files ?? 0,
    roots: counts.roots ?? 0,
    projects: counts.projects ?? 0,
    skipped: counts.skipped ?? 0,
    enriched: counts.enriched ?? 0,
    rootPaths,
  };
}

export function scanTree(
  db: DatabaseSync,
  options: { roots?: string[]; maxDepth?: number; force?: boolean } = {},
): ScanStats {
  const started = Date.now();
  const maxDepth = Math.max(1, Math.min(options.maxDepth ?? DEFAULT_MAX_DEPTH, 30));
  const force = options.force === true;

  const rawRoots =
    options.roots && options.roots.length > 0
      ? options.roots.map(normalizePath)
      : listRoots(db).map((r) => r.path);

  if (rawRoots.length === 0) {
    throw new ToolError(
      "no roots to scan; pass paths or register a root folder with fs_label first",
    );
  }

  const stats: ScanStats = {
    roots: rawRoots,
    scannedDirs: 0,
    scannedFiles: 0,
    added: 0,
    updated: 0,
    unchanged: 0,
    removed: 0,
    skippedDirs: 0,
    unreadableDirs: 0,
    durationMs: 0,
  };

  const selectNode = db.prepare("SELECT * FROM nodes WHERE path = ?");
  const selectChildren = db.prepare("SELECT path FROM nodes WHERE parent_path = ?");
  const insertNode = db.prepare(
    `INSERT INTO nodes (path, parent_path, name, kind, label, label_source, mtime_ms, size, ext, scanned_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const updateNode = db.prepare(
    `UPDATE nodes
     SET parent_path = ?, name = ?, kind = ?, label = ?, label_source = ?, mtime_ms = ?, size = ?, ext = ?, scanned_at = ?
     WHERE path = ?`,
  );

  db.exec("BEGIN");
  try {
    for (const rootPath of rawRoots) {
      let rootStat: ReturnType<typeof lstatSync>;
      try {
        rootStat = lstatSync(rootPath);
      } catch {
        throw new ToolError(`scan path does not exist: ${rootPath}`);
      }
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new ToolError(`scan path must be a real directory: ${rootPath}`);
      }

      const stack: { dirPath: string; depth: number }[] = [{ dirPath: rootPath, depth: 0 }];

      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) break;
        const { dirPath, depth } = current;

        let dirStat: ReturnType<typeof lstatSync>;
        try {
          dirStat = lstatSync(dirPath);
        } catch {
          stats.unreadableDirs++;
          continue;
        }
        if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) continue;

        const dirName = nameOf(dirPath);
        const existing = selectNode.get(dirPath) as FsNode | undefined;

        let effectiveLabel: FolderLabel | null = existing?.label ?? null;
        let effectiveSource: LabelSource | null = existing?.label_source ?? null;

        if (depth > 0 && existing?.label_source !== "user") {
          if (isDefaultSkip(dirPath, dirName)) {
            effectiveLabel = "skip";
            effectiveSource = "auto";
          }
        }

        if (effectiveLabel === "skip") {
          if (!existing) {
            insertNode.run(
              dirPath,
              parentOf(dirPath),
              dirName,
              "dir",
              "skip",
              effectiveSource ?? "auto",
              dirStat.mtimeMs,
              0,
              "",
              started,
            );
            stats.added++;
          } else if (force || existing.mtime_ms !== dirStat.mtimeMs || existing.label !== "skip") {
            updateNode.run(
              parentOf(dirPath),
              dirName,
              "dir",
              "skip",
              effectiveSource ?? "auto",
              dirStat.mtimeMs,
              0,
              "",
              started,
              dirPath,
            );
            stats.updated++;
          } else {
            stats.unchanged++;
          }
          stats.removed += deleteDescendants(db, dirPath);
          stats.skippedDirs++;
          continue;
        }

        let entries: Dirent[];
        try {
          entries = readdirSync(dirPath, { withFileTypes: true });
        } catch {
          stats.unreadableDirs++;
          continue;
        }

        stats.scannedDirs++;

        if (existing?.label_source !== "user") {
          if (entries.some((e) => isProjectMarker(e.name))) {
            effectiveLabel = "project";
            effectiveSource = "auto";
          } else if (existing?.label === "project" && existing.label_source === "auto") {
            effectiveLabel = null;
            effectiveSource = null;
          }
        }

        if (!existing) {
          insertNode.run(
            dirPath,
            parentOf(dirPath),
            dirName,
            "dir",
            effectiveLabel,
            effectiveSource,
            dirStat.mtimeMs,
            0,
            "",
            started,
          );
          stats.added++;
        } else if (
          force ||
          existing.mtime_ms !== dirStat.mtimeMs ||
          existing.label !== effectiveLabel ||
          existing.label_source !== effectiveSource
        ) {
          updateNode.run(
            parentOf(dirPath),
            dirName,
            "dir",
            effectiveLabel,
            effectiveSource,
            dirStat.mtimeMs,
            0,
            "",
            started,
            dirPath,
          );
          stats.updated++;
        } else {
          stats.unchanged++;
        }

        const currentChildPaths = new Set<string>();
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue;
          const childPath = join(dirPath, entry.name);
          currentChildPaths.add(childPath);

          if (entry.isDirectory()) {
            if (depth + 1 <= maxDepth) {
              stack.push({ dirPath: childPath, depth: depth + 1 });
            }
          } else if (entry.isFile()) {
            let fileStat: ReturnType<typeof lstatSync>;
            try {
              fileStat = lstatSync(childPath);
            } catch {
              continue;
            }
            stats.scannedFiles++;
            const existingFile = selectNode.get(childPath) as FsNode | undefined;
            const ext = extname(entry.name).toLowerCase();
            if (!existingFile) {
              insertNode.run(
                childPath,
                dirPath,
                entry.name,
                "file",
                null,
                null,
                fileStat.mtimeMs,
                fileStat.size,
                ext,
                started,
              );
              stats.added++;
            } else if (
              force ||
              existingFile.mtime_ms !== fileStat.mtimeMs ||
              existingFile.size !== fileStat.size
            ) {
              updateNode.run(
                dirPath,
                entry.name,
                "file",
                null,
                null,
                fileStat.mtimeMs,
                fileStat.size,
                ext,
                started,
                childPath,
              );
              stats.updated++;
            } else {
              stats.unchanged++;
            }
          }
        }

        if (force || !existing || existing.mtime_ms !== dirStat.mtimeMs) {
          const dbChildren = selectChildren.all(dirPath) as { path: string }[];
          for (const row of dbChildren) {
            if (!currentChildPaths.has(row.path)) {
              stats.removed += deleteNodeAndDescendants(db, row.path);
            }
          }
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  stats.durationMs = Date.now() - started;
  return stats;
}

function safeReadText(filePath: string, maxBytes: number): string | null {
  if (isSecretFile(basename(filePath))) return null;
  let fd: number | undefined;
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    const toRead = Math.min(stat.size, maxBytes);
    if (toRead <= 0) return "";
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(toRead);
    const bytesRead = readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function sanitizeText(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (findSecrets(trimmed).length > 0) return "[redacted: secret pattern detected]";
  return trimmed;
}

function parsePackageJson(raw: string): { name?: string; description?: string; version?: string } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: { name?: string; description?: string; version?: string } = {};
    if (typeof parsed.name === "string" && parsed.name.trim()) {
      const safe = sanitizeText(parsed.name);
      if (safe) out.name = safe;
    }
    if (typeof parsed.description === "string" && parsed.description.trim()) {
      const safe = sanitizeText(parsed.description);
      if (safe) out.description = safe.slice(0, 300);
    }
    if (typeof parsed.version === "string" && parsed.version.trim()) {
      const safe = sanitizeText(parsed.version);
      if (safe) out.version = safe;
    }
    return out;
  } catch {
    return {};
  }
}

function parsePyprojectToml(raw: string): {
  name?: string;
  description?: string;
  version?: string;
} {
  const out: { name?: string; description?: string; version?: string } = {};
  let section = "";
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const secMatch = trimmed.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      section = secMatch[1]?.trim() ?? "";
      continue;
    }
    if (section !== "project" && section !== "tool.poetry") continue;
    const kv = trimmed.match(/^(name|description|version)\s*=\s*["']([^"']*)["']/);
    if (!kv) continue;
    const key = kv[1] as "name" | "description" | "version";
    const val = sanitizeText(kv[2] ?? "");
    if (val && !out[key]) {
      out[key] = key === "description" ? val.slice(0, 300) : val;
    }
  }
  return out;
}

function parseReadme(raw: string): { title?: string; excerpt?: string } {
  const lines = raw.split(/\r?\n/);
  let title: string | undefined;
  const excerptLines: string[] = [];
  let inCodeFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    if (!title && /^#\s+/.test(trimmed)) {
      const safe = sanitizeText(trimmed.replace(/^#+\s+/, ""));
      if (safe) title = safe.slice(0, 120);
      continue;
    }
    if (!trimmed) {
      if (excerptLines.length > 0) break;
      continue;
    }
    if (/^(?:#|!\[|\[!\[|<img|<a|<div|<p|---)/i.test(trimmed)) continue;
    excerptLines.push(trimmed);
    if (excerptLines.join(" ").length >= 280) break;
  }

  const out: { title?: string; excerpt?: string } = {};
  if (title) out.title = title;
  const joined = sanitizeText(excerptLines.join(" "));
  if (joined) out.excerpt = joined.slice(0, 300);
  return out;
}

const FS_ENRICH_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    summary: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["summary", "tags"],
  additionalProperties: false,
};

function sanitizeTags(rawTags: string[] | undefined): string[] {
  if (!rawTags || rawTags.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawTags) {
    const safe = sanitizeText(raw);
    if (!safe) continue;
    const tag = safe.slice(0, 60);
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= 20) break;
  }
  return out;
}

function appendTagsToSummary(summary: string | null, tags: string[]): string | null {
  if (tags.length === 0) return summary;
  const tagSuffix = `[tags: ${tags.join(", ")}]`;
  if (!summary) return tagSuffix.slice(0, 500);
  if (summary.includes("[tags:")) return summary.slice(0, 500);
  return `${summary} ${tagSuffix}`.slice(0, 500);
}

interface PreparedDir {
  dirPath: string;
  existing: FsNode | undefined;
  statMtimeMs: number;
  entryNames: string[];
  meta: Record<string, unknown>;
  summaryParts: string[];
  cachedResult?: EnrichResult;
  semanticItem?: EnrichItem;
}

function buildSemanticItem(
  dirPath: string,
  existing: FsNode | undefined,
  entryNames: string[],
  meta: Record<string, unknown>,
  readmeFile: string | undefined,
): EnrichItem {
  const safeChildren = entryNames
    .filter((n) => !isSecretFile(n) && !isDefaultSkip(join(dirPath, n), n))
    .slice(0, 40);

  const lines: string[] = [`folder: ${nameOf(dirPath)}`];
  if (existing?.label) lines.push(`label: ${existing.label}`);
  if (safeChildren.length > 0) lines.push(`entries: ${safeChildren.join(", ")}`);
  if (meta.packageJson) lines.push(`package.json: ${JSON.stringify(meta.packageJson)}`);
  if (meta.pyproject) lines.push(`pyproject.toml: ${JSON.stringify(meta.pyproject)}`);
  if (meta.readme) lines.push(`readme: ${JSON.stringify(meta.readme)}`);

  const noteCandidates = safeChildren
    .filter((n) => n !== readmeFile && /\.(?:md|txt|rst)$/i.test(n) && !isSecretFile(n))
    .slice(0, 2);

  for (const noteFile of noteCandidates) {
    const raw = safeReadText(join(dirPath, noteFile), 1024);
    if (!raw) continue;
    const safe = sanitizeText(raw.slice(0, 400));
    if (safe) lines.push(`excerpt(${noteFile}): ${safe}`);
  }

  const rawContent = lines.join("\n").slice(0, 3000);
  const safeContent = sanitizeText(rawContent) ?? `folder: ${nameOf(dirPath)}`;
  return {
    id: dirPath,
    kind: existing?.label ?? "dir",
    content: safeContent,
  };
}

function prepareDirectoryEnrichment(
  db: DatabaseSync,
  rawPath: string,
  options: EnrichOptions = {},
): PreparedDir {
  const dirPath = normalizePath(rawPath);
  const existing = getNode(db, dirPath);

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(dirPath);
  } catch {
    throw new ToolError(`directory does not exist: ${dirPath}`);
  }
  if (!stat.isDirectory()) {
    throw new ToolError(`only directories can be enriched: ${dirPath}`);
  }

  let entryNames: string[];
  try {
    entryNames = readdirSync(dirPath);
  } catch {
    throw new ToolError(`cannot read directory: ${dirPath}`);
  }

  const findEntry = (candidates: string[]) =>
    entryNames.find((n) => candidates.includes(n.toLowerCase()));

  const pkgFile = findEntry(["package.json"]);
  const pyFile = findEntry(["pyproject.toml"]);
  const readmeFile = findEntry(["readme.md", "readme.txt", "readme"]);
  const hasGit = entryNames.some((n) => n.toLowerCase() === ".git");

  const metaFiles = [pkgFile, pyFile, readmeFile].filter((f): f is string => Boolean(f));
  const hasManual = options.summary !== undefined || options.tags !== undefined;

  if (!options.force && !options.semantic && !hasManual && existing?.enriched_at) {
    const anyNewer = metaFiles.some((f) => {
      try {
        return lstatSync(join(dirPath, f)).mtimeMs > (existing.enriched_at ?? 0);
      } catch {
        return false;
      }
    });
    if (!anyNewer) {
      return {
        dirPath,
        existing,
        statMtimeMs: stat.mtimeMs,
        entryNames,
        meta: {},
        summaryParts: [],
        cachedResult: {
          path: dirPath,
          cached: true,
          summary: existing.summary,
          meta: existing.meta_json
            ? (JSON.parse(existing.meta_json) as Record<string, unknown>)
            : null,
        },
      };
    }
  }

  const meta: Record<string, unknown> = {};
  if (hasGit) meta.hasGit = true;

  const summaryParts: string[] = [];

  if (pkgFile) {
    const raw = safeReadText(join(dirPath, pkgFile), 8192);
    if (raw !== null) {
      const pkg = parsePackageJson(raw);
      if (Object.keys(pkg).length > 0) meta.packageJson = pkg;
      if (pkg.name) summaryParts.push(pkg.version ? `${pkg.name}@${pkg.version}` : pkg.name);
      if (pkg.description) summaryParts.push(pkg.description);
    }
  }

  if (pyFile) {
    const raw = safeReadText(join(dirPath, pyFile), 8192);
    if (raw !== null) {
      const py = parsePyprojectToml(raw);
      if (Object.keys(py).length > 0) meta.pyproject = py;
      if (py.name && !meta.packageJson) {
        summaryParts.push(py.version ? `${py.name}@${py.version}` : py.name);
      }
      if (py.description && !summaryParts.includes(py.description)) {
        summaryParts.push(py.description);
      }
    }
  }

  if (readmeFile) {
    const raw = safeReadText(join(dirPath, readmeFile), 4096);
    if (raw !== null) {
      const readme = parseReadme(raw);
      if (Object.keys(readme).length > 0) meta.readme = readme;
      if (readme.title && summaryParts.length === 0) summaryParts.push(readme.title);
      if (readme.excerpt && !summaryParts.some((p) => p.includes(readme.excerpt ?? ""))) {
        summaryParts.push(readme.excerpt);
      }
    }
  }

  return {
    dirPath,
    existing,
    statMtimeMs: stat.mtimeMs,
    entryNames,
    meta,
    summaryParts,
    ...(options.semantic
      ? { semanticItem: buildSemanticItem(dirPath, existing, entryNames, meta, readmeFile) }
      : {}),
  };
}

function persistDirectoryEnrichment(
  db: DatabaseSync,
  prepared: PreparedDir,
  options: EnrichOptions,
  semanticData?: { summary?: unknown; tags?: unknown; backend?: string },
): EnrichResult {
  const { dirPath, existing, statMtimeMs, entryNames, meta, summaryParts } = prepared;
  const manualSummary = options.summary !== undefined ? sanitizeText(options.summary) : undefined;
  const manualTags = sanitizeTags(options.tags);

  let semanticSummary: string | null = null;
  let semanticTags: string[] = [];
  if (semanticData) {
    if (typeof semanticData.summary === "string") {
      semanticSummary = sanitizeText(semanticData.summary);
    }
    if (Array.isArray(semanticData.tags)) {
      semanticTags = sanitizeTags(
        semanticData.tags.filter((t): t is string => typeof t === "string"),
      );
    }
    meta.semantic = {
      backend: semanticData.backend ?? "none",
      ...(semanticSummary ? { summary: semanticSummary } : {}),
      ...(semanticTags.length > 0 ? { tags: semanticTags } : {}),
    };
  }

  const combinedTags = sanitizeTags([...manualTags, ...semanticTags]);
  if (combinedTags.length > 0) {
    meta.tags = combinedTags;
  }
  if (options.summary !== undefined || options.tags !== undefined) {
    meta.manual = true;
  }

  let baseSummary: string | null;
  if (manualSummary !== undefined) {
    baseSummary = manualSummary;
  } else if (semanticSummary) {
    baseSummary = semanticSummary;
  } else if (summaryParts.length > 0) {
    const rawSummary = summaryParts.join(" — ").slice(0, 500);
    baseSummary = rawSummary ? sanitizeText(rawSummary) : null;
  } else {
    baseSummary = existing?.summary ?? null;
  }

  const summary = appendTagsToSummary(baseSummary, combinedTags);
  const metaJson = Object.keys(meta).length > 0 ? JSON.stringify(meta) : null;
  const now = Date.now();

  if (existing) {
    db.prepare("UPDATE nodes SET summary = ?, meta_json = ?, enriched_at = ? WHERE path = ?").run(
      summary,
      metaJson,
      now,
      dirPath,
    );
  } else {
    const dirName = nameOf(dirPath);
    const label: FolderLabel | null = isDefaultSkip(dirPath, dirName)
      ? "skip"
      : entryNames.some(isProjectMarker)
        ? "project"
        : null;
    db.prepare(
      `INSERT INTO nodes (path, parent_path, name, kind, label, label_source, mtime_ms, size, ext, scanned_at, enriched_at, summary, meta_json)
       VALUES (?, ?, ?, 'dir', ?, ?, ?, 0, '', ?, ?, ?, ?)`,
    ).run(
      dirPath,
      parentOf(dirPath),
      dirName,
      label,
      label ? "auto" : null,
      statMtimeMs,
      now,
      now,
      summary,
      metaJson,
    );
  }

  return {
    path: dirPath,
    cached: false,
    summary,
    meta: Object.keys(meta).length > 0 ? meta : null,
  };
}

export async function enrichDirectory(
  db: DatabaseSync,
  rawPath: string,
  options: EnrichOptions = {},
): Promise<EnrichResult> {
  const prepared = prepareDirectoryEnrichment(db, rawPath, options);
  if (prepared.cachedResult) return prepared.cachedResult;

  let semanticData: { summary?: unknown; tags?: unknown; backend?: string } | undefined;
  if (options.semantic && prepared.semanticItem) {
    const batch = await enrichBatch([prepared.semanticItem], FS_ENRICH_SCHEMA, {
      schemaVersion: "ops-fs-v1",
      ...options.enrichOpts,
    });
    const first = batch.results[0];
    if (first) {
      semanticData = {
        ...first.data,
        backend: first.backend,
      };
    }
  }

  return persistDirectoryEnrichment(db, prepared, options, semanticData);
}

export async function enrichPending(
  db: DatabaseSync,
  options: {
    limit?: number;
    force?: boolean;
    semantic?: boolean;
    enrichOpts?: EnrichBatchOptions;
  } = {},
): Promise<EnrichResult[]> {
  const limit = Math.max(1, Math.min(options.limit ?? 20, 100));
  const sql = options.force
    ? "SELECT path FROM nodes WHERE kind = 'dir' AND label IN ('project', 'root') ORDER BY path ASC LIMIT ?"
    : "SELECT path FROM nodes WHERE kind = 'dir' AND label IN ('project', 'root') AND enriched_at IS NULL ORDER BY path ASC LIMIT ?";
  const rows = db.prepare(sql).all(limit) as { path: string }[];

  const preparedList: PreparedDir[] = [];
  for (const row of rows) {
    if (!existsSync(row.path)) continue;
    preparedList.push(
      prepareDirectoryEnrichment(db, row.path, {
        ...(options.force !== undefined ? { force: options.force } : {}),
        ...(options.semantic !== undefined ? { semantic: options.semantic } : {}),
      }),
    );
  }

  const semanticMap = new Map<string, { summary?: unknown; tags?: unknown; backend?: string }>();
  if (options.semantic) {
    const items = preparedList
      .map((p) => p.semanticItem)
      .filter((item): item is EnrichItem => Boolean(item));
    if (items.length > 0) {
      const batch = await enrichBatch(items, FS_ENRICH_SCHEMA, {
        schemaVersion: "ops-fs-v1",
        ...options.enrichOpts,
      });
      for (const r of batch.results) {
        semanticMap.set(r.id, { ...r.data, backend: r.backend });
      }
    }
  }

  const results: EnrichResult[] = [];
  for (const prepared of preparedList) {
    if (prepared.cachedResult) {
      results.push(prepared.cachedResult);
      continue;
    }
    results.push(
      persistDirectoryEnrichment(
        db,
        prepared,
        {
          ...(options.force !== undefined ? { force: options.force } : {}),
          ...(options.semantic !== undefined ? { semantic: options.semantic } : {}),
        },
        semanticMap.get(prepared.dirPath),
      ),
    );
  }
  return results;
}

function toFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .split(/\s+/)
    .map((t) => t.replace(/["*^():]/g, ""))
    .filter(Boolean);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" ");
}

export function searchNodes(
  db: DatabaseSync,
  options: {
    query?: string;
    label?: FolderLabel;
    kind?: NodeKind;
    ext?: string;
    underPath?: string;
    limit?: number;
  } = {},
): FsNode[] {
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  const where: string[] = [];
  const params: (string | number)[] = [];

  if (options.label) {
    where.push("n.label = ?");
    params.push(options.label);
  }
  if (options.kind) {
    where.push("n.kind = ?");
    params.push(options.kind);
  }
  if (options.ext) {
    const normExt = options.ext.startsWith(".")
      ? options.ext.toLowerCase()
      : `.${options.ext.toLowerCase()}`;
    where.push("n.ext = ?");
    params.push(normExt);
  }
  if (options.underPath) {
    const prefix = descendantPrefix(normalizePath(options.underPath));
    where.push("substr(n.path, 1, ?) = ?");
    params.push(prefix.length, prefix);
  }

  const ftsQuery = options.query ? toFtsQuery(options.query) : "";
  const whereSql = where.length > 0 ? `AND ${where.join(" AND ")}` : "";

  if (ftsQuery) {
    const sql = `
      SELECT n.*
      FROM nodes_fts
      JOIN nodes n ON n.id = nodes_fts.rowid
      WHERE nodes_fts MATCH ?
      ${whereSql}
      ORDER BY bm25(nodes_fts), n.path ASC
      LIMIT ?
    `;
    return db.prepare(sql).all(ftsQuery, ...params, limit) as unknown as FsNode[];
  }

  const plainWhere = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const sql = `SELECT n.* FROM nodes n ${plainWhere} ORDER BY n.path ASC LIMIT ?`;
  return db.prepare(sql).all(...params, limit) as unknown as FsNode[];
}

export const DEFAULT_TREE_MAX_CHARS = 45_000;

export interface TreeEntry {
  path: string;
  name: string;
  kind: NodeKind;
  label: FolderLabel | null;
  size: number;
  summary: string | null;
  children?: TreeEntry[];
}

export interface BrowseTreeOptions {
  path?: string | undefined;
  depth?: number | undefined;
  maxEntries?: number | undefined;
  offset?: number | undefined;
  maxChars?: number | undefined;
  refresh?: boolean | undefined;
}

export interface BrowseTreeResult {
  tree: TreeEntry[];
  offset: number;
  returnedEntries: number;
  totalEntries: number;
  truncated: boolean;
  nextOffset: number | null;
  refreshed: boolean;
  indexedAt: string | null;
}

function toTreeEntry(node: FsNode): TreeEntry {
  return {
    path: node.path,
    name: node.name,
    kind: node.kind,
    label: node.label,
    size: node.size,
    summary: node.summary,
  };
}

/**
 * Check an existing on-disk directory against its immediate indexed children in SQLite.
 * When new or deleted top-level entries (such as a newly created `videos/` folder) are
 * detected on disk, incrementally syncs only the changed immediate entries while respecting
 * default and user skip/noise rules.
 */
export function refreshShallowDirectory(db: DatabaseSync, rawDirPath: string, depth = 2): boolean {
  const dirPath = normalizePath(rawDirPath);
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return false;

  const existing = getNode(db, dirPath);
  if (existing?.label === "skip") return false;

  let entries: Dirent[];
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }

  const diskEntries = entries.filter((e) => !e.isSymbolicLink() && (e.isDirectory() || e.isFile()));
  const dbChildren = db
    .prepare("SELECT * FROM nodes WHERE parent_path = ?")
    .all(dirPath) as unknown as FsNode[];
  const dbByPath = new Map<string, FsNode>();
  for (const row of dbChildren) {
    dbByPath.set(row.path, row);
  }

  const diskPaths = new Set<string>();
  const addedEntries: Dirent[] = [];
  const kindChangedPaths = new Set<string>();
  const staleChildDirs: string[] = [];

  for (const entry of diskEntries) {
    const childPath = join(dirPath, entry.name);
    diskPaths.add(childPath);
    const expectedKind: NodeKind = entry.isDirectory() ? "dir" : "file";
    const dbRow = dbByPath.get(childPath);
    if (!dbRow) {
      addedEntries.push(entry);
    } else if (dbRow.kind !== expectedKind) {
      kindChangedPaths.add(childPath);
      addedEntries.push(entry);
    } else if (
      depth >= 2 &&
      expectedKind === "dir" &&
      dbRow.label !== "skip" &&
      staleChildDirs.length < 40
    ) {
      try {
        const childStat = lstatSync(childPath);
        if (
          childStat.isDirectory() &&
          !childStat.isSymbolicLink() &&
          childStat.mtimeMs !== dbRow.mtime_ms
        ) {
          staleChildDirs.push(childPath);
        }
      } catch {
        // Ignore unreadable child directory during shallow drift check.
      }
    }
  }

  const removedNodes = dbChildren.filter(
    (n) => !diskPaths.has(n.path) || kindChangedPaths.has(n.path),
  );

  if (
    existing &&
    addedEntries.length === 0 &&
    removedNodes.length === 0 &&
    staleChildDirs.length === 0
  ) {
    return false;
  }

  const now = Date.now();
  const dirName = nameOf(dirPath);
  let effectiveLabel: FolderLabel | null = existing?.label ?? null;
  let effectiveSource: LabelSource | null = existing?.label_source ?? null;
  if (existing?.label_source !== "user") {
    if (entries.some((e) => isProjectMarker(e.name))) {
      effectiveLabel = "project";
      effectiveSource = "auto";
    } else if (existing?.label === "project" && existing.label_source === "auto") {
      effectiveLabel = null;
      effectiveSource = null;
    }
  }

  const insertNode = db.prepare(
    `INSERT INTO nodes (path, parent_path, name, kind, label, label_source, mtime_ms, size, ext, scanned_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const dirsToScan: string[] = [...staleChildDirs];

  db.exec("BEGIN");
  try {
    if (!existing) {
      insertNode.run(
        dirPath,
        parentOf(dirPath),
        dirName,
        "dir",
        effectiveLabel,
        effectiveSource,
        dirStat.mtimeMs,
        0,
        "",
        now,
      );
    } else {
      db.prepare(
        `UPDATE nodes
         SET parent_path = ?, name = ?, kind = 'dir', label = ?, label_source = ?, mtime_ms = ?, scanned_at = ?
         WHERE path = ?`,
      ).run(
        parentOf(dirPath),
        dirName,
        effectiveLabel,
        effectiveSource,
        dirStat.mtimeMs,
        now,
        dirPath,
      );
    }

    for (const removed of removedNodes) {
      deleteNodeAndDescendants(db, removed.path);
    }

    for (const entry of addedEntries) {
      const childPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (isDefaultSkip(childPath, entry.name)) {
          let childMtime = now;
          try {
            childMtime = lstatSync(childPath).mtimeMs;
          } catch {
            // Keep fallback timestamp when stat fails on restricted system folder.
          }
          insertNode.run(
            childPath,
            dirPath,
            entry.name,
            "dir",
            "skip",
            "auto",
            childMtime,
            0,
            "",
            now,
          );
        } else {
          dirsToScan.push(childPath);
        }
      } else if (entry.isFile()) {
        try {
          const fileStat = lstatSync(childPath);
          if (fileStat.isFile() && !fileStat.isSymbolicLink()) {
            const ext = extname(entry.name).toLowerCase();
            insertNode.run(
              childPath,
              dirPath,
              entry.name,
              "file",
              null,
              null,
              fileStat.mtimeMs,
              fileStat.size,
              ext,
              now,
            );
          }
        } catch {
          // Skip transient or unreadable file.
        }
      }
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (dirsToScan.length > 0) {
    const subDepth = Math.max(1, Math.min(depth, 2));
    scanTree(db, { roots: dirsToScan, maxDepth: subDepth });
    db.prepare("UPDATE nodes SET scanned_at = ? WHERE path = ?").run(Date.now(), dirPath);
  }

  return true;
}

export function browseTree(db: DatabaseSync, options: BrowseTreeOptions = {}): BrowseTreeResult {
  const depth = Math.max(0, Math.min(options.depth ?? 2, 5));
  const maxEntries = Math.max(1, Math.min(options.maxEntries ?? 100, 300));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const maxChars = Math.max(2_000, Math.min(options.maxChars ?? DEFAULT_TREE_MAX_CHARS, 55_000));

  let refreshed = false;
  let roots: FsNode[];
  if (options.path) {
    const targetPath = normalizePath(options.path);
    if (options.refresh !== false) {
      refreshed = refreshShallowDirectory(db, targetPath, depth);
    }
    const rootNode = getNode(db, targetPath);
    roots = rootNode ? [rootNode] : [];
  } else {
    let currentRoots = listRoots(db);
    if (options.refresh !== false) {
      for (const root of currentRoots) {
        if (refreshShallowDirectory(db, root.path, depth)) {
          refreshed = true;
        }
      }
      if (refreshed) {
        currentRoots = listRoots(db);
      }
    }
    roots = currentRoots;
  }

  const latestScannedAt = roots.reduce((acc, r) => Math.max(acc, r.scanned_at), 0);
  const indexedAt =
    roots.length > 0 && latestScannedAt > 0 ? new Date(latestScannedAt).toISOString() : null;

  const selectAllChildren = db.prepare(
    "SELECT * FROM nodes WHERE parent_path = ? ORDER BY kind ASC, name ASC",
  );
  const childrenByParent = new Map<string, FsNode[]>();
  const parentByChildPath = new Map<string, string>();
  const items: FsNode[] = [];

  let frontier: { node: FsNode; curDepth: number }[] = roots.map((node) => ({
    node,
    curDepth: 0,
  }));

  while (frontier.length > 0) {
    const nextFrontier: { node: FsNode; curDepth: number }[] = [];
    for (const { node, curDepth } of frontier) {
      if (node.kind !== "dir" || node.label === "skip" || curDepth >= depth) continue;
      const children = selectAllChildren.all(node.path) as unknown as FsNode[];
      childrenByParent.set(node.path, children);
      for (const child of children) {
        parentByChildPath.set(child.path, node.path);
        items.push(child);
        if (child.kind === "dir" && child.label !== "skip" && curDepth + 1 < depth) {
          nextFrontier.push({ node: child, curDepth: curDepth + 1 });
        }
      }
    }
    frontier = nextFrontier;
  }

  const totalEntries = items.length;

  const makeResponse = (count: number): BrowseTreeResult => {
    const slice = items.slice(offset, offset + count);
    const returnedEntries = slice.length;
    const truncated = offset + returnedEntries < totalEntries;
    const nextOffset = truncated ? offset + returnedEntries : null;

    let tree: TreeEntry[];
    if (returnedEntries === 0) {
      tree = offset === 0 ? roots.map(toTreeEntry) : [];
    } else {
      const neededPaths = new Set<string>();
      if (offset === 0) {
        for (const r of roots) neededPaths.add(r.path);
      }
      for (const child of slice) {
        let cur: string | undefined = child.path;
        while (cur !== undefined && !neededPaths.has(cur)) {
          neededPaths.add(cur);
          cur = parentByChildPath.get(cur);
        }
      }

      const buildEntry = (node: FsNode): TreeEntry => {
        const entry = toTreeEntry(node);
        const kids = childrenByParent.get(node.path)?.filter((c) => neededPaths.has(c.path));
        if (kids && kids.length > 0) {
          entry.children = kids.map(buildEntry);
        }
        return entry;
      };

      tree = roots.filter((r) => neededPaths.has(r.path)).map(buildEntry);
    }

    return {
      tree,
      offset,
      returnedEntries,
      totalEntries,
      truncated,
      nextOffset,
      refreshed,
      indexedAt,
    };
  };

  const available = Math.max(0, Math.min(maxEntries, totalEntries - offset));
  if (available === 0) {
    return makeResponse(0);
  }

  const fullCandidate = makeResponse(available);
  if (JSON.stringify(fullCandidate, null, 2).length <= maxChars) {
    return fullCandidate;
  }

  let lo = 1;
  let hi = available - 1;
  let best = makeResponse(1);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = makeResponse(mid);
    if (JSON.stringify(candidate, null, 2).length <= maxChars) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function getTree(db: DatabaseSync, options: BrowseTreeOptions = {}): TreeEntry[] {
  return browseTree(db, options).tree;
}
