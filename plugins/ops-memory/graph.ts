import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { opsHome } from "./lib/core/config.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";

export const MAX_OBSERVATIONS = 100;
export const MAX_ENTITIES = 10000;
export const DEFAULT_SEARCH_LIMIT = 10;
export const COMPACT_OBSERVATION_LIMIT = 6;

export const NODE_TYPES = [
  "person",
  "project",
  "tool",
  "concept",
  "preference",
  "trait",
  "mental_model",
  "convention",
  "decision",
  "matter",
  "organization",
  "component",
] as const;

export const OBSERVATION_CATEGORIES = [
  "fact",
  "preference",
  "trait",
  "mental_model",
  "decision",
] as const;

export type ObservationCategory = (typeof OBSERVATION_CATEGORIES)[number];

export interface Observation {
  text: string;
  /** Day the observation was recorded (YYYY-MM-DD), so readers can judge freshness. */
  at: string;
  category?: ObservationCategory;
  confidence?: number;
  conflictKey?: string;
}

export interface Entity {
  name: string;
  type: string;
  scope: string;
  observations: Observation[];
  totalObservations?: number;
  properties?: Record<string, unknown>;
  confidence?: number;
}

export interface SearchResult extends Graph {
  totalMatches?: number;
}

export interface SearchOptions {
  compact?: boolean;
}

export interface Relation {
  from: string;
  to: string;
  type: string;
}

export interface Graph {
  entities: Entity[];
  relations: Relation[];
}

export interface QueryWhere {
  text?: string;
  type?: string;
  scope?: string;
  category?: ObservationCategory;
  as_of?: string;
  min_confidence?: number;
  properties?: Record<string, string>;
}

export interface QueryTraverse {
  relation?: string;
  direction?: "out" | "in" | "both";
  max_depth?: number;
}

export type QuerySelectField =
  | "id"
  | "name"
  | "type"
  | "scope"
  | "properties"
  | "confidence"
  | "observations"
  | "edges"
  | "created_at"
  | "updated_at";

export interface QueryAst {
  where?: QueryWhere;
  traverse?: QueryTraverse;
  select?: QuerySelectField[];
  limit?: number;
}

const DEFAULT_SELECT: QuerySelectField[] = [
  "name",
  "type",
  "scope",
  "properties",
  "confidence",
  "observations",
  "edges",
];

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS episodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  timestamp TEXT NOT NULL,
  summary TEXT
);

CREATE TABLE IF NOT EXISTS nodes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'global',
  properties JSONB NOT NULL DEFAULT (jsonb('{}')),
  confidence REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_scope_type ON nodes(scope, type);

CREATE TABLE IF NOT EXISTS observations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  category TEXT NOT NULL DEFAULT 'fact',
  content TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1.0,
  conflict_key TEXT,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  recorded_at TEXT NOT NULL,
  superseded_by INTEGER REFERENCES observations(id) ON DELETE SET NULL,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_obs_node_active ON observations(node_id, valid_to);
CREATE INDEX IF NOT EXISTS idx_obs_conflict ON observations(node_id, conflict_key, valid_to);
CREATE INDEX IF NOT EXISTS idx_obs_category ON observations(category);

CREATE TABLE IF NOT EXISTS edges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  target_id INTEGER NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  relation TEXT NOT NULL,
  properties JSONB NOT NULL DEFAULT (jsonb('{}')),
  confidence REAL NOT NULL DEFAULT 1.0,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  recorded_at TEXT NOT NULL,
  superseded_by INTEGER REFERENCES edges(id) ON DELETE SET NULL,
  episode_id INTEGER REFERENCES episodes(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id, valid_to);
CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id, valid_to);
CREATE INDEX IF NOT EXISTS idx_edges_relation ON edges(relation, valid_to);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  content,
  content='observations',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS obs_ai AFTER INSERT ON observations BEGIN
  INSERT INTO memory_fts(rowid, content) VALUES (new.id, new.content);
END;

CREATE TRIGGER IF NOT EXISTS obs_ad AFTER DELETE ON observations BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, content) VALUES('delete', old.id, old.content);
END;

CREATE TRIGGER IF NOT EXISTS obs_au AFTER UPDATE ON observations BEGIN
  INSERT INTO memory_fts(memory_fts, rowid, content) VALUES('delete', old.id, old.content);
  INSERT INTO memory_fts(rowid, content) VALUES (new.id, new.content);
END;
`;

export function memoryPath(): string {
  const override = process.env.OPS_MEMORY_FILE;
  if (override) {
    return /\.json$/i.test(override) ? override.replace(/\.json$/i, ".sqlite") : override;
  }
  return join(opsHome(), "memory", "memory.sqlite");
}

export function legacyJsonPath(): string {
  const override = process.env.OPS_MEMORY_FILE;
  if (override) {
    return /\.json$/i.test(override) ? override : join(dirname(override), "graph.json");
  }
  return join(opsHome(), "memory", "graph.json");
}

const key = (name: string) => name.trim().toLowerCase();
const nowIso = () => new Date().toISOString();
const today = () => nowIso().slice(0, 10);
const wordTokens = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const GRAMMAR_STOPWORDS = new Set([
  "a",
  "about",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "do",
  "does",
  "for",
  "from",
  "had",
  "has",
  "have",
  "how",
  "i",
  "in",
  "into",
  "is",
  "it",
  "its",
  "me",
  "my",
  "no",
  "not",
  "of",
  "on",
  "or",
  "our",
  "so",
  "than",
  "that",
  "the",
  "their",
  "them",
  "then",
  "there",
  "these",
  "they",
  "this",
  "to",
  "up",
  "us",
  "was",
  "we",
  "were",
  "what",
  "when",
  "where",
  "which",
  "who",
  "whom",
  "why",
  "with",
  "you",
  "your",
]);

const GENERIC_QUERY_TOKENS = new Set(["user", "users"]);

interface CompiledTerm {
  term: string;
  prefix: string;
}

function stemPrefix(term: string): string {
  for (const suffix of ["ations", "ation", "ities", "ity", "ers", "er", "ing", "ed", "ies"]) {
    if (term.endsWith(suffix) && term.length - suffix.length >= 5) {
      return term.slice(0, -suffix.length);
    }
  }
  if (
    term.endsWith("s") &&
    !term.endsWith("ss") &&
    !term.endsWith("us") &&
    !term.endsWith("is") &&
    term.length - 1 >= 4
  ) {
    return term.slice(0, -1);
  }
  return term;
}

function compileQueryTerms(
  query: string,
  filter?: { scope?: string; type?: string },
): CompiledTerm[] {
  const all = [...new Set(wordTokens(query))];
  if (all.length === 0) return [];

  const echo = new Set<string>(GENERIC_QUERY_TOKENS);
  if (filter?.scope) {
    if (filter.scope === "global") echo.add("global");
    else if (filter.scope.startsWith("project:")) echo.add("project");
  }
  if (filter?.type) {
    for (const t of wordTokens(filter.type)) echo.add(t);
  }

  const specific = all.filter((t) => !GRAMMAR_STOPWORDS.has(t) && !echo.has(t));
  const nonGrammar = all.filter((t) => !GRAMMAR_STOPWORDS.has(t));
  const chosen = specific.length > 0 ? specific : nonGrammar.length > 0 ? nonGrammar : all;
  return chosen.map((term) => ({ term, prefix: stemPrefix(term) }));
}

function ftsClauseForTerms(terms: readonly CompiledTerm[]): string {
  return terms
    .map(({ prefix }) => {
      const escaped = prefix.replaceAll('"', '""');
      return prefix.length >= 3 ? `"${escaped}"*` : `"${escaped}"`;
    })
    .join(" OR ");
}

function wordMatchesTerm(word: string, { term, prefix }: CompiledTerm): "exact" | "prefix" | null {
  if (word === term) return "exact";
  if (prefix.length >= 3 && word.startsWith(prefix)) return "prefix";
  return null;
}

function matchWordsScore(
  words: readonly string[],
  terms: readonly CompiledTerm[],
  exactWeight: number,
  prefixWeight: number,
  matchedIndices: Set<number>,
): number {
  if (!words.length || !terms.length) return 0;
  let score = 0;
  for (let i = 0; i < terms.length; i++) {
    const compiled = terms[i];
    if (!compiled) continue;
    let best = 0;
    for (const w of words) {
      const kind = wordMatchesTerm(w, compiled);
      if (kind === "exact") {
        best = exactWeight;
        break;
      }
      if (kind === "prefix" && prefixWeight > best) {
        best = prefixWeight;
      }
    }
    if (best > 0) {
      matchedIndices.add(i);
      score += best;
    }
  }
  return score;
}

function selectPreviewObservations(
  observations: readonly Observation[],
  maxObservations: number,
  terms: readonly CompiledTerm[],
): Observation[] {
  if (observations.length <= maxObservations) return [...observations];
  const pickedIndices = new Set<number>();

  if (terms.length > 0) {
    const scoredMatches: { idx: number; hits: number }[] = [];
    for (let idx = 0; idx < observations.length; idx++) {
      const obs = observations[idx];
      if (!obs) continue;
      const words = wordTokens(obs.text);
      const matched = new Set<number>();
      matchWordsScore(words, terms, 1, 1, matched);
      if (matched.size > 0) {
        scoredMatches.push({ idx, hits: matched.size });
      }
    }
    scoredMatches.sort((a, b) => b.hits - a.hits || b.idx - a.idx);
    for (const m of scoredMatches.slice(0, maxObservations)) {
      pickedIndices.add(m.idx);
    }
  }

  for (let idx = observations.length - 1; idx >= 0 && pickedIndices.size < maxObservations; idx--) {
    pickedIndices.add(idx);
  }

  return [...pickedIndices]
    .sort((a, b) => a - b)
    .map((idx) => observations[idx])
    .filter((o): o is Observation => o !== undefined);
}

function normalizeAsOf(asOf: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(asOf) ? `${asOf}T23:59:59.999Z` : asOf;
}

function clampConfidence(value: number | undefined, fallback = 1.0): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function parseProps(jsonText: unknown): Record<string, unknown> {
  if (typeof jsonText !== "string" || !jsonText) return {};
  try {
    const parsed = JSON.parse(jsonText) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function migrateFromJsonIfNeeded(db: DatabaseSync): void {
  const jsonPath = legacyJsonPath();
  if (!existsSync(jsonPath)) return;

  db.exec("BEGIN IMMEDIATE");
  let migrated = false;
  try {
    const counts = db.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number };
    const epCounts = db.prepare("SELECT COUNT(*) AS cnt FROM episodes").get() as { cnt: number };
    if (counts.cnt === 0 && epCounts.cnt === 0 && existsSync(jsonPath)) {
      let raw: Graph;
      try {
        raw = JSON.parse(readFileSync(jsonPath, "utf8")) as Graph;
      } catch (err) {
        throw new ToolError(`Memory file ${jsonPath} is not valid JSON: ${(err as Error).message}`);
      }
      const ts = nowIso();
      const epRes = db
        .prepare("INSERT INTO episodes (source, timestamp, summary) VALUES (?, ?, ?)")
        .run("migration:graph.json", ts, `Imported from ${jsonPath}`);
      const episodeId = Number(epRes.lastInsertRowid);

      const insertNode = db.prepare(
        "INSERT INTO nodes (name, name_key, type, scope, properties, confidence, created_at, updated_at) VALUES (?, ?, ?, ?, jsonb('{}'), 1.0, ?, ?)",
      );
      const insertObs = db.prepare(
        "INSERT INTO observations (node_id, category, content, confidence, conflict_key, valid_from, valid_to, recorded_at, superseded_by, episode_id) VALUES (?, 'fact', ?, 1.0, NULL, ?, NULL, ?, NULL, ?)",
      );
      const insertEdge = db.prepare(
        "INSERT INTO edges (source_id, target_id, relation, properties, confidence, valid_from, valid_to, recorded_at, superseded_by, episode_id) VALUES (?, ?, ?, jsonb('{}'), 1.0, ?, NULL, ?, NULL, ?)",
      );

      const nodeIdByKey = new Map<string, number>();
      const seenObsByNode = new Map<number, Set<string>>();

      for (const e of raw.entities ?? []) {
        if (!e?.name) continue;
        const nk = key(e.name);
        let nodeId = nodeIdByKey.get(nk);
        if (nodeId === undefined) {
          const res = insertNode.run(
            e.name.trim(),
            nk,
            e.type || "concept",
            e.scope || "global",
            ts,
            ts,
          );
          nodeId = Number(res.lastInsertRowid);
          nodeIdByKey.set(nk, nodeId);
          seenObsByNode.set(nodeId, new Set());
        }
        const seen = seenObsByNode.get(nodeId) ?? new Set<string>();
        for (const o of e.observations ?? []) {
          const text = typeof o?.text === "string" ? o.text.trim() : "";
          if (!text || seen.has(text)) continue;
          seen.add(text);
          const at = typeof o.at === "string" && o.at ? o.at : today();
          insertObs.run(nodeId, text, at, at, episodeId);
        }
      }

      const seenEdges = new Set<string>();
      for (const r of raw.relations ?? []) {
        if (!r?.from || !r?.to || !r?.type) continue;
        const fromId = nodeIdByKey.get(key(r.from));
        const toId = nodeIdByKey.get(key(r.to));
        if (fromId === undefined || toId === undefined) continue;
        const edgeKey = `${fromId}:${toId}:${r.type}`;
        if (seenEdges.has(edgeKey)) continue;
        seenEdges.add(edgeKey);
        insertEdge.run(fromId, toId, r.type, ts, ts, episodeId);
      }
      migrated = true;
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }

  if (migrated && existsSync(jsonPath)) {
    renameSync(jsonPath, `${jsonPath}.migrated`);
  }
}

export function withDb<T>(fn: (db: DatabaseSync) => T): T {
  const path = memoryPath();
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec(SCHEMA_SQL);
    migrateFromJsonIfNeeded(db);
    return fn(db);
  } finally {
    db.close();
  }
}

interface NodeRow {
  id: number;
  name: string;
  name_key: string;
  type: string;
  scope: string;
  properties_json: string;
  confidence: number;
  created_at: string;
  updated_at: string;
}

interface ObsRow {
  id: number;
  node_id: number;
  category: ObservationCategory;
  content: string;
  confidence: number;
  conflict_key: string | null;
  valid_from: string;
  valid_to: string | null;
  recorded_at: string;
}

interface EdgeRow {
  id: number;
  source_id: number;
  target_id: number;
  source_name: string;
  target_name: string;
  relation: string;
  properties_json: string;
  confidence: number;
  valid_from: string;
  valid_to: string | null;
}

function hydrateEntities(
  db: DatabaseSync,
  nodes: NodeRow[],
  preview?: { maxObservations: number; terms: readonly CompiledTerm[] },
): Graph {
  if (!nodes.length) return { entities: [], relations: [] };
  const nodeIds = nodes.map((n) => n.id);
  const placeholders = nodeIds.map(() => "?").join(",");

  const obsRows = db
    .prepare(
      `SELECT id, node_id, category, content, confidence, conflict_key, valid_from, valid_to, recorded_at
       FROM observations
       WHERE node_id IN (${placeholders}) AND valid_to IS NULL
       ORDER BY id ASC`,
    )
    .all(...nodeIds) as unknown as ObsRow[];

  const obsByNode = new Map<number, Observation[]>();
  for (const o of obsRows) {
    const list = obsByNode.get(o.node_id) ?? [];
    const entry: Observation = {
      text: o.content,
      at: o.valid_from.slice(0, 10),
    };
    if (o.category !== "fact") entry.category = o.category;
    if (o.confidence !== 1) entry.confidence = o.confidence;
    if (o.conflict_key) entry.conflictKey = o.conflict_key;
    list.push(entry);
    obsByNode.set(o.node_id, list);
  }

  const edgeRows = db
    .prepare(
      `SELECT s.name AS source_name, t.name AS target_name, e.relation
       FROM edges e
       JOIN nodes s ON s.id = e.source_id
       JOIN nodes t ON t.id = e.target_id
       WHERE (e.source_id IN (${placeholders}) OR e.target_id IN (${placeholders}))
         AND e.valid_to IS NULL
       ORDER BY e.id ASC`,
    )
    .all(...nodeIds, ...nodeIds) as unknown as {
    source_name: string;
    target_name: string;
    relation: string;
  }[];

  const entities: Entity[] = nodes.map((n) => {
    const props = parseProps(n.properties_json);
    const allObs = obsByNode.get(n.id) ?? [];
    const observations = preview
      ? selectPreviewObservations(allObs, preview.maxObservations, preview.terms)
      : allObs;
    const entity: Entity = {
      name: n.name,
      type: n.type,
      scope: n.scope,
      observations,
    };
    if (allObs.length > observations.length) {
      entity.totalObservations = allObs.length;
    }
    if (Object.keys(props).length > 0) entity.properties = props;
    if (n.confidence !== 1) entity.confidence = n.confidence;
    return entity;
  });

  const relations: Relation[] = edgeRows.map((r) => ({
    from: r.source_name,
    to: r.target_name,
    type: r.relation,
  }));

  return { entities, relations };
}

export function loadGraph(): Graph {
  return withDb((db) => {
    const nodes = db
      .prepare(
        "SELECT id, name, name_key, type, scope, json(properties) AS properties_json, confidence, created_at, updated_at FROM nodes ORDER BY id ASC",
      )
      .all() as unknown as NodeRow[];
    return hydrateEntities(db, nodes);
  });
}

export interface RememberEntityInput {
  name: string;
  type: string;
  scope?: string;
  observations?: string[];
  category?: ObservationCategory;
  confidence?: number;
  conflictKey?: string;
  properties?: Record<string, unknown>;
}

export interface Remember {
  entities?: RememberEntityInput[];
  relations?: Relation[];
}

export function remember(input: Remember) {
  return withDb((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const ts = nowIso();
      const epRes = db
        .prepare("INSERT INTO episodes (source, timestamp, summary) VALUES (?, ?, ?)")
        .run("memory_remember", ts, null);
      const episodeId = Number(epRes.lastInsertRowid);

      const getNodeByKey = db.prepare(
        "SELECT id, name, name_key, type, scope, json(properties) AS properties_json, confidence FROM nodes WHERE name_key = ?",
      );
      const insertNode = db.prepare(
        "INSERT INTO nodes (name, name_key, type, scope, properties, confidence, created_at, updated_at) VALUES (?, ?, ?, ?, jsonb(?), ?, ?, ?)",
      );
      const updateNode = db.prepare(
        "UPDATE nodes SET type = ?, scope = COALESCE(?, scope), properties = jsonb(?), confidence = ?, updated_at = ? WHERE id = ?",
      );
      const findActiveObs = db.prepare(
        "SELECT id FROM observations WHERE node_id = ? AND content = ? AND valid_to IS NULL",
      );
      const insertObs = db.prepare(
        "INSERT INTO observations (node_id, category, content, confidence, conflict_key, valid_from, valid_to, recorded_at, superseded_by, episode_id) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)",
      );
      const supersedeObs = db.prepare(
        "UPDATE observations SET valid_to = ?, superseded_by = ? WHERE node_id = ? AND conflict_key = ? AND valid_to IS NULL AND id != ?",
      );
      const countActiveObs = db.prepare(
        "SELECT COUNT(*) AS cnt FROM observations WHERE node_id = ? AND valid_to IS NULL",
      );

      let created = 0;
      let observed = 0;

      for (const e of input.entities ?? []) {
        const trimmedName = e.name.trim();
        const nk = key(trimmedName);
        const existing = getNodeByKey.get(nk) as
          | {
              id: number;
              name: string;
              type: string;
              scope: string;
              properties_json: string;
              confidence: number;
            }
          | undefined;

        let nodeId: number;
        const conf = clampConfidence(e.confidence, existing?.confidence ?? 1.0);
        if (!existing) {
          const propsJson = JSON.stringify(e.properties ?? {});
          const res = insertNode.run(
            trimmedName,
            nk,
            e.type,
            e.scope ?? "global",
            propsJson,
            conf,
            ts,
            ts,
          );
          nodeId = Number(res.lastInsertRowid);
          created++;
        } else {
          nodeId = existing.id;
          const mergedProps = e.properties
            ? { ...parseProps(existing.properties_json), ...e.properties }
            : parseProps(existing.properties_json);
          updateNode.run(e.type, e.scope ?? null, JSON.stringify(mergedProps), conf, ts, nodeId);
        }

        const category: ObservationCategory = e.category ?? "fact";
        const obsConf = clampConfidence(e.confidence, 1.0);
        const conflictKey = e.conflictKey?.trim() || null;

        for (const text of e.observations ?? []) {
          if (findActiveObs.get(nodeId, text)) continue;
          const res = insertObs.run(
            nodeId,
            category,
            text,
            obsConf,
            conflictKey,
            ts,
            ts,
            episodeId,
          );
          const newId = Number(res.lastInsertRowid);
          if (conflictKey) {
            supersedeObs.run(ts, newId, nodeId, conflictKey, newId);
          }
          observed++;
        }

        const activeCount = (countActiveObs.get(nodeId) as { cnt: number }).cnt;
        if (activeCount > MAX_OBSERVATIONS) {
          throw new ToolError(
            `${trimmedName} would have more than ${MAX_OBSERVATIONS} observations; forget outdated ones first`,
          );
        }
      }

      const totalNodes = (db.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number })
        .cnt;
      if (totalNodes > MAX_ENTITIES) {
        throw new ToolError(`memory holds at most ${MAX_ENTITIES} entities`);
      }

      const findActiveEdge = db.prepare(
        "SELECT id FROM edges WHERE source_id = ? AND target_id = ? AND relation = ? AND valid_to IS NULL",
      );
      const insertEdge = db.prepare(
        "INSERT INTO edges (source_id, target_id, relation, properties, confidence, valid_from, valid_to, recorded_at, superseded_by, episode_id) VALUES (?, ?, ?, jsonb('{}'), 1.0, ?, NULL, ?, NULL, ?)",
      );

      let related = 0;
      for (const r of input.relations ?? []) {
        const fromRow = getNodeByKey.get(key(r.from)) as { id: number } | undefined;
        if (!fromRow) throw new ToolError(`relation endpoint "${r.from}" is not an entity`);
        const toRow = getNodeByKey.get(key(r.to)) as { id: number } | undefined;
        if (!toRow) throw new ToolError(`relation endpoint "${r.to}" is not an entity`);
        if (findActiveEdge.get(fromRow.id, toRow.id, r.type)) continue;
        insertEdge.run(fromRow.id, toRow.id, r.type, ts, ts, episodeId);
        related++;
      }

      db.exec("COMMIT");
      return { created, observed, related };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
}

export interface Forget {
  entities?: string[];
  observations?: { entity: string; text: string }[];
  relations?: Relation[];
}

export function forget(input: Forget) {
  return withDb((db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const entityCountBefore = (
        db.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number }
      ).cnt;
      const edgeCountBefore = (
        db.prepare("SELECT COUNT(*) AS cnt FROM edges WHERE valid_to IS NULL").get() as {
          cnt: number;
        }
      ).cnt;

      const deleteNode = db.prepare("DELETE FROM nodes WHERE name_key = ?");
      for (const name of input.entities ?? []) {
        deleteNode.run(key(name));
      }

      const getNodeId = db.prepare("SELECT id FROM nodes WHERE name_key = ?");
      const deleteEdge = db.prepare(
        "DELETE FROM edges WHERE source_id = ? AND target_id = ? AND relation = ? AND valid_to IS NULL",
      );
      for (const r of input.relations ?? []) {
        const from = getNodeId.get(key(r.from)) as { id: number } | undefined;
        const to = getNodeId.get(key(r.to)) as { id: number } | undefined;
        if (from && to) {
          deleteEdge.run(from.id, to.id, r.type);
        }
      }

      const deleteObs = db.prepare(
        "DELETE FROM observations WHERE node_id = ? AND content = ? AND valid_to IS NULL",
      );
      let observations = 0;
      for (const o of input.observations ?? []) {
        const node = getNodeId.get(key(o.entity)) as { id: number } | undefined;
        if (!node) continue;
        const res = deleteObs.run(node.id, o.text);
        observations += Number(res.changes);
      }

      const entityCountAfter = (
        db.prepare("SELECT COUNT(*) AS cnt FROM nodes").get() as { cnt: number }
      ).cnt;
      const edgeCountAfter = (
        db.prepare("SELECT COUNT(*) AS cnt FROM edges WHERE valid_to IS NULL").get() as {
          cnt: number;
        }
      ).cnt;

      db.exec("COMMIT");
      return {
        entities: entityCountBefore - entityCountAfter,
        relations: edgeCountBefore - edgeCountAfter,
        observations,
      };
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  });
}

/** Entities ranked by informative query term coverage, name boost, and body hits (in-memory Graph helper). */
export function search(
  graph: Graph,
  query: string,
  filter: { scope?: string; type?: string } = {},
  limit: number = DEFAULT_SEARCH_LIMIT,
  options: SearchOptions = {},
): SearchResult {
  const terms = compileQueryTerms(query, filter);
  const queryKey = key(query);
  const compact = options.compact !== false;
  const candidates = graph.entities.filter(
    (e) => (!filter.scope || e.scope === filter.scope) && (!filter.type || e.type === filter.type),
  );

  let matchedEntities: Entity[];
  if (!terms.length) {
    matchedEntities = [...candidates].sort((a, b) => a.name.localeCompare(b.name));
  } else {
    matchedEntities = candidates
      .map((e) => {
        const matched = new Set<number>();
        const nameScore =
          matchWordsScore(wordTokens(e.name), terms, 4, 3, matched) +
          (key(e.name) === queryKey ? 3 : 0);
        const typeScore = filter.type
          ? 0
          : matchWordsScore(wordTokens(e.type), terms, 1.5, 1, matched);
        const propScore = e.properties
          ? matchWordsScore(wordTokens(JSON.stringify(e.properties)), terms, 2, 1.5, matched)
          : 0;
        const bodyWords = wordTokens(e.observations.map((o) => o.text).join(" "));
        const bodyScore = matchWordsScore(bodyWords, terms, 1.5, 1, matched);
        const score = matched.size * 5 + nameScore + typeScore + propScore + bodyScore;
        return { e, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.e.name.localeCompare(b.e.name))
      .map((x) => x.e);
  }

  const totalMatches = matchedEntities.length;
  const sliced = matchedEntities.slice(0, limit).map((e) => {
    if (!compact || e.observations.length <= COMPACT_OBSERVATION_LIMIT) return e;
    return {
      ...e,
      observations: selectPreviewObservations(e.observations, COMPACT_OBSERVATION_LIMIT, terms),
      totalObservations: e.observations.length,
    };
  });

  const result = neighborhood(graph, sliced);
  return totalMatches > sliced.length ? { ...result, totalMatches } : result;
}

/** SQLite FTS5 + BM25 search with informative-term coverage, name boost, and compact preview bounds. */
export function searchDb(
  query: string,
  filter: { scope?: string; type?: string } = {},
  limit: number = DEFAULT_SEARCH_LIMIT,
  options: SearchOptions = {},
): SearchResult {
  return withDb((db) => {
    const terms = compileQueryTerms(query, filter);
    const queryKey = key(query);
    const compact = options.compact !== false;
    const preview = compact ? { maxObservations: COMPACT_OBSERVATION_LIMIT, terms } : undefined;

    const whereParts: string[] = [];
    const params: (string | number)[] = [];

    if (filter.scope) {
      whereParts.push("n.scope = ?");
      params.push(filter.scope);
    }
    if (filter.type) {
      whereParts.push("n.type = ?");
      params.push(filter.type);
    }

    const whereSql = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : "";
    const candidates = db
      .prepare(
        `SELECT n.id, n.name, n.name_key, n.type, n.scope, json(n.properties) AS properties_json, n.confidence, n.created_at, n.updated_at
         FROM nodes n ${whereSql} ORDER BY n.name ASC`,
      )
      .all(...params) as unknown as NodeRow[];

    if (!terms.length) {
      const totalMatches = candidates.length;
      const hydrated = hydrateEntities(db, candidates.slice(0, limit), preview);
      return totalMatches > hydrated.entities.length ? { ...hydrated, totalMatches } : hydrated;
    }

    const ftsQuery = ftsClauseForTerms(terms);
    const ftsFilterSql = whereParts.length ? `AND ${whereParts.join(" AND ")}` : "";
    const ftsRows = db
      .prepare(
        `SELECT o.node_id, o.content, bm25(memory_fts) AS rank
         FROM memory_fts
         JOIN observations o ON o.id = memory_fts.rowid
         JOIN nodes n ON n.id = o.node_id
         WHERE memory_fts MATCH ? AND o.valid_to IS NULL ${ftsFilterSql}`,
      )
      .all(ftsQuery, ...params) as unknown as {
      node_id: number;
      content: string;
      rank: number;
    }[];

    const ftsHitsByNode = new Map<number, { scores: number[]; words: string[] }>();
    for (const r of ftsRows) {
      // bm25() in SQLite is negative (more negative = better match); convert to positive score.
      const hitScore = Math.max(0.1, -r.rank);
      const entry = ftsHitsByNode.get(r.node_id) ?? { scores: [], words: [] };
      entry.scores.push(hitScore);
      entry.words.push(...wordTokens(r.content));
      ftsHitsByNode.set(r.node_id, entry);
    }

    const rankedAll = candidates
      .map((n) => {
        const matched = new Set<number>();
        const nameScore =
          matchWordsScore(wordTokens(n.name), terms, 4, 3, matched) +
          (n.name_key === queryKey ? 3 : 0);
        const typeScore = filter.type
          ? 0
          : matchWordsScore(wordTokens(n.type), terms, 1.5, 1, matched);
        const propScore = matchWordsScore(wordTokens(n.properties_json), terms, 2, 1.5, matched);

        const ftsEntry = ftsHitsByNode.get(n.id);
        let ftsScore = 0;
        if (ftsEntry) {
          matchWordsScore(ftsEntry.words, terms, 1, 1, matched);
          const sorted = [...ftsEntry.scores].sort((a, b) => b - a);
          const top = sorted[0] ?? 0;
          const extra = sorted.slice(1, 5).reduce((sum, s) => sum + s * 0.35, 0);
          ftsScore = top + extra;
        }

        const score =
          matched.size > 0 || ftsScore > 0
            ? matched.size * 5 + nameScore + typeScore + propScore + ftsScore
            : 0;
        return { n, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.n.name.localeCompare(b.n.name));

    const totalMatches = rankedAll.length;
    const ranked = rankedAll.slice(0, limit).map((x) => x.n);
    const hydrated = hydrateEntities(db, ranked, preview);
    return totalMatches > hydrated.entities.length ? { ...hydrated, totalMatches } : hydrated;
  });
}

/** The entities with every relation that touches them. */
export function neighborhood(graph: Graph, entities: Entity[]) {
  const names = new Set(entities.map((e) => key(e.name)));
  return {
    entities,
    relations: graph.relations.filter((r) => names.has(key(r.from)) || names.has(key(r.to))),
  };
}

export function openEntities(graph: Graph, names: string[]) {
  const wanted = new Set(names.map(key));
  const found = graph.entities.filter((e) => wanted.has(key(e.name)));
  const missing = names.filter((n) => !found.some((e) => key(e.name) === key(n)));
  return { ...neighborhood(graph, found), ...(missing.length ? { missing } : {}) };
}

export function openEntitiesDb(names: string[]) {
  return withDb((db) => {
    const keys = [...new Set(names.map(key))];
    if (!keys.length) return { entities: [], relations: [], missing: names };
    const placeholders = keys.map(() => "?").join(",");
    const nodes = db
      .prepare(
        `SELECT id, name, name_key, type, scope, json(properties) AS properties_json, confidence, created_at, updated_at
         FROM nodes WHERE name_key IN (${placeholders}) ORDER BY id ASC`,
      )
      .all(...keys) as unknown as NodeRow[];
    const graph = hydrateEntities(db, nodes);
    const foundKeys = new Set(nodes.map((n) => n.name_key));
    const missing = names.filter((n) => !foundKeys.has(key(n)));
    return { ...graph, ...(missing.length ? { missing } : {}) };
  });
}

export function statusDb() {
  return withDb((db) => {
    const nodes = db.prepare("SELECT scope, type FROM nodes").all() as unknown as {
      scope: string;
      type: string;
    }[];
    const edges = (
      db.prepare("SELECT COUNT(*) AS cnt FROM edges WHERE valid_to IS NULL").get() as {
        cnt: number;
      }
    ).cnt;
    const obsRows = db
      .prepare(
        "SELECT category, COUNT(*) AS cnt FROM observations WHERE valid_to IS NULL GROUP BY category",
      )
      .all() as unknown as { category: string; cnt: number }[];
    const episodes = (db.prepare("SELECT COUNT(*) AS cnt FROM episodes").get() as { cnt: number })
      .cnt;

    const scopes: Record<string, number> = {};
    const types: Record<string, number> = {};
    for (const n of nodes) {
      scopes[n.scope] = (scopes[n.scope] ?? 0) + 1;
      types[n.type] = (types[n.type] ?? 0) + 1;
    }
    const categories: Record<string, number> = {};
    let observations = 0;
    for (const r of obsRows) {
      categories[r.category] = r.cnt;
      observations += r.cnt;
    }

    return {
      path: memoryPath(),
      backend: "sqlite",
      entities: nodes.length,
      relations: edges,
      observations,
      episodes,
      scopes,
      types,
      categories,
    };
  });
}

function buildTemporalClause(
  alias: string,
  asOf: string | undefined,
): {
  sql: string;
  params: string[];
} {
  if (!asOf) {
    return { sql: `${alias}.valid_to IS NULL`, params: [] };
  }
  const bound = normalizeAsOf(asOf);
  return {
    sql: `${alias}.valid_from <= ? AND (${alias}.valid_to IS NULL OR ${alias}.valid_to > ?)`,
    params: [bound, bound],
  };
}

export function queryGraph(ast: QueryAst) {
  return withDb((db) => {
    const where = ast.where ?? {};
    const limit = ast.limit ?? 20;
    const selectFields = new Set<QuerySelectField>(
      ast.select?.length ? ast.select : DEFAULT_SELECT,
    );

    const obsTemporal = buildTemporalClause("o", where.as_of);
    const edgeTemporal = buildTemporalClause("e", where.as_of);

    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (where.type) {
      conditions.push("n.type = ?");
      params.push(where.type);
    }
    if (where.scope) {
      conditions.push("n.scope = ?");
      params.push(where.scope);
    }
    if (where.min_confidence !== undefined) {
      conditions.push("n.confidence >= ?");
      params.push(where.min_confidence);
    }
    if (where.properties) {
      for (const [propKey, propVal] of Object.entries(where.properties)) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(propKey)) {
          throw new ToolError(`invalid property filter key: ${propKey}`);
        }
        conditions.push("CAST(jsonb_extract(n.properties, ?) AS TEXT) = ?");
        params.push(`$.${propKey}`, propVal);
      }
    }
    if (where.category) {
      conditions.push(
        `EXISTS (SELECT 1 FROM observations o WHERE o.node_id = n.id AND o.category = ? AND ${obsTemporal.sql})`,
      );
      params.push(where.category, ...obsTemporal.params);
    }

    const terms = where.text ? compileQueryTerms(where.text, where) : [];
    if (terms.length) {
      const ftsQuery = ftsClauseForTerms(terms);
      const nameLikes = terms.map(() => "n.name_key LIKE ?").join(" OR ");
      conditions.push(
        `(n.id IN (SELECT o.node_id FROM memory_fts f JOIN observations o ON o.id = f.rowid WHERE memory_fts MATCH ? AND ${obsTemporal.sql}) OR (${nameLikes}))`,
      );
      params.push(ftsQuery, ...obsTemporal.params, ...terms.map((t) => `%${t.prefix}%`));
    }

    const whereSql = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const seedNodes = db
      .prepare(
        `SELECT n.id, n.name, n.name_key, n.type, n.scope, json(n.properties) AS properties_json, n.confidence, n.created_at, n.updated_at
         FROM nodes n ${whereSql}
         ORDER BY n.name ASC
         LIMIT ?`,
      )
      .all(...params, limit) as unknown as NodeRow[];

    if (!seedNodes.length) {
      return { nodes: [], count: 0 };
    }

    let resultNodes: { row: NodeRow; depth: number }[] = seedNodes.map((row) => ({
      row,
      depth: 0,
    }));

    if (ast.traverse) {
      const direction = ast.traverse.direction ?? "both";
      const maxDepth = ast.traverse.max_depth ?? 2;
      const relation = ast.traverse.relation ?? null;
      const seedIds = seedNodes.map((n) => n.id);
      const seedPlaceholders = seedIds.map(() => "?").join(",");

      const bfsRows = db
        .prepare(
          `WITH RECURSIVE bfs(node_id, depth, path) AS (
             SELECT id, 0, ',' || id || ','
             FROM nodes
             WHERE id IN (${seedPlaceholders})
             UNION ALL
             SELECT
               CASE WHEN e.source_id = bfs.node_id THEN e.target_id ELSE e.source_id END AS next_id,
               bfs.depth + 1,
               bfs.path || CASE WHEN e.source_id = bfs.node_id THEN e.target_id ELSE e.source_id END || ','
             FROM bfs
             JOIN edges e ON (
               (? = 'out' AND e.source_id = bfs.node_id) OR
               (? = 'in' AND e.target_id = bfs.node_id) OR
               (? = 'both' AND (e.source_id = bfs.node_id OR e.target_id = bfs.node_id))
             )
             WHERE bfs.depth < ?
               AND (${edgeTemporal.sql})
               AND (? IS NULL OR e.relation = ?)
               AND instr(bfs.path, ',' || CASE WHEN e.source_id = bfs.node_id THEN e.target_id ELSE e.source_id END || ',') = 0
           )
           SELECT node_id, MIN(depth) AS depth
           FROM bfs
           GROUP BY node_id
           ORDER BY depth ASC, node_id ASC`,
        )
        .all(
          ...seedIds,
          direction,
          direction,
          direction,
          maxDepth,
          ...edgeTemporal.params,
          relation,
          relation,
        ) as unknown as { node_id: number; depth: number }[];

      const allIds = bfsRows.map((r) => r.node_id);
      const depthById = new Map(bfsRows.map((r) => [r.node_id, r.depth]));
      const allPlaceholders = allIds.map(() => "?").join(",");
      const allNodeRows = db
        .prepare(
          `SELECT id, name, name_key, type, scope, json(properties) AS properties_json, confidence, created_at, updated_at
           FROM nodes WHERE id IN (${allPlaceholders})`,
        )
        .all(...allIds) as unknown as NodeRow[];
      const rowById = new Map(allNodeRows.map((r) => [r.id, r]));
      resultNodes = bfsRows
        .map((b) => ({ row: rowById.get(b.node_id), depth: depthById.get(b.node_id) ?? 0 }))
        .filter((x): x is { row: NodeRow; depth: number } => Boolean(x.row));
    }

    const nodeIds = resultNodes.map((x) => x.row.id);
    const idPlaceholders = nodeIds.map(() => "?").join(",");

    const obsByNode = new Map<number, ObsRow[]>();
    if (selectFields.has("observations")) {
      const obsConds = [`o.node_id IN (${idPlaceholders})`, obsTemporal.sql];
      const obsParams: (string | number)[] = [...nodeIds, ...obsTemporal.params];
      if (where.category) {
        obsConds.push("o.category = ?");
        obsParams.push(where.category);
      }
      if (where.min_confidence !== undefined) {
        obsConds.push("o.confidence >= ?");
        obsParams.push(where.min_confidence);
      }
      const obsRows = db
        .prepare(
          `SELECT o.id, o.node_id, o.category, o.content, o.confidence, o.conflict_key, o.valid_from, o.valid_to, o.recorded_at
           FROM observations o
           WHERE ${obsConds.join(" AND ")}
           ORDER BY o.id ASC`,
        )
        .all(...obsParams) as unknown as ObsRow[];
      for (const o of obsRows) {
        const list = obsByNode.get(o.node_id) ?? [];
        list.push(o);
        obsByNode.set(o.node_id, list);
      }
    }

    const edgesByNode = new Map<number, EdgeRow[]>();
    if (selectFields.has("edges")) {
      const edgeRows = db
        .prepare(
          `SELECT e.id, e.source_id, e.target_id, s.name AS source_name, t.name AS target_name,
                  e.relation, json(e.properties) AS properties_json, e.confidence, e.valid_from, e.valid_to
           FROM edges e
           JOIN nodes s ON s.id = e.source_id
           JOIN nodes t ON t.id = e.target_id
           WHERE (e.source_id IN (${idPlaceholders}) OR e.target_id IN (${idPlaceholders}))
             AND (${edgeTemporal.sql})
           ORDER BY e.id ASC`,
        )
        .all(...nodeIds, ...nodeIds, ...edgeTemporal.params) as unknown as EdgeRow[];
      for (const edge of edgeRows) {
        if (nodeIds.includes(edge.source_id)) {
          const list = edgesByNode.get(edge.source_id) ?? [];
          list.push(edge);
          edgesByNode.set(edge.source_id, list);
        }
        if (edge.target_id !== edge.source_id && nodeIds.includes(edge.target_id)) {
          const list = edgesByNode.get(edge.target_id) ?? [];
          list.push(edge);
          edgesByNode.set(edge.target_id, list);
        }
      }
    }

    const projected = resultNodes.map(({ row, depth }) => {
      const out: Record<string, unknown> = {};
      if (selectFields.has("id")) out.id = row.id;
      if (selectFields.has("name")) out.name = row.name;
      if (selectFields.has("type")) out.type = row.type;
      if (selectFields.has("scope")) out.scope = row.scope;
      if (selectFields.has("properties")) out.properties = parseProps(row.properties_json);
      if (selectFields.has("confidence")) out.confidence = row.confidence;
      if (selectFields.has("created_at")) out.created_at = row.created_at;
      if (selectFields.has("updated_at")) out.updated_at = row.updated_at;
      if (ast.traverse) out.depth = depth;
      if (selectFields.has("observations")) {
        out.observations = (obsByNode.get(row.id) ?? []).map((o) => ({
          id: o.id,
          category: o.category,
          text: o.content,
          confidence: o.confidence,
          conflictKey: o.conflict_key ?? undefined,
          valid_from: o.valid_from,
          valid_to: o.valid_to ?? undefined,
        }));
      }
      if (selectFields.has("edges")) {
        out.edges = (edgesByNode.get(row.id) ?? []).map((e) => ({
          from: e.source_name,
          to: e.target_name,
          relation: e.relation,
          confidence: e.confidence,
          properties: parseProps(e.properties_json),
        }));
      }
      return out;
    });

    return { nodes: projected, count: projected.length };
  });
}
