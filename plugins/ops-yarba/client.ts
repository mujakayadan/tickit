import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { opsHome } from "./lib/core/config.ts";
import { checkPath, isWithinRoot } from "./lib/core/paths.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";

const DEFAULT_MCP_URL = "https://api.yarba.app/mcp";
const MCP_PATH = "/mcp";
const DISCOVERY_TIMEOUT_MS = 5_000;
const READ_TIMEOUT_MS = 30_000;
const WRITE_TIMEOUT_MS = 120_000;
const PDF_MAX_BYTES = 25 * 1024 * 1024;

const PORTFOLIO_SHORT = 300;
const PORTFOLIO_BULLET = 500;
const PORTFOLIO_STORY = 4_000;
const PORTFOLIO_MAX_SECTIONS = 40;
const PORTFOLIO_MAX_ITEMS = 40;
const PORTFOLIO_MAX_KEYS = 40;
const PORTFOLIO_MAX_DEPTH = 6;

const MCP_MAX_STRING = 16_000;
const MCP_MAX_ITEMS = 100;
const MCP_MAX_KEYS = 80;
const MCP_MAX_DEPTH = 8;

const RESUME_ID_RE = /^(?:[a-fA-F0-9]{24}|[A-Za-z0-9_-]{8,64})$/;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const STATUS_FILTER_RE = /^[A-Za-z0-9 _-]{1,64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const KNOWN_SCOPE_RE =
  /\b(?:profiles:(?:read|write)|resumes:(?:read|write)|cover_letters:write|applications:(?:read|write))\b/gi;
const DEFAULT_POLL_INTERVAL_MS = 2_000;

const IN_PROGRESS_JOB_STATES = new Set([
  "queued",
  "pending",
  "running",
  "in_progress",
  "analyzing",
  "tailoring",
  "compiling",
  "fitting",
  "finalizing",
]);

const FAILED_JOB_STATES = new Set(["failed", "cancelled", "canceled", "error"]);

const MCP_TOOL_SCOPE_MAP: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["profiles:read", ["get_portfolio"]],
  ["profiles:write", ["update_portfolio"]],
  ["resumes:read", ["list_resume_templates", "list_resumes", "get_resume", "get_resume_pdf"]],
  ["resumes:write", ["create_resume", "regenerate_resume", "fit_resume_pages"]],
  ["cover_letters:write", ["create_cover_letter"]],
  ["applications:read", ["list_applications"]],
];

const MISSING_TOKEN_REMEDIATION =
  "Set YARBA_AGENT_TOKEN or save a YARBA Agent Token (include 'profiles:write' scope for yarba_portfolio_update) to ~/.ops/yarba.token or ~/.ops/yarba.env (mode 0600; hot-reloaded without restart). Never paste the token into chat.";

const REJECTED_TOKEN_REMEDIATION =
  "YARBA rejected the configured Agent Token. Mint a valid YARBA Agent Token (include 'profiles:write' scope for yarba_portfolio_update) in YARBA Settings -> Agent Tokens, then update YARBA_AGENT_TOKEN, ~/.ops/yarba.token, or ~/.ops/yarba.env (mode 0600; hot-reloaded without restart). Never paste the token into chat.";

export function formatMissingScopeRemediation(scopes: readonly string[]): string {
  const unique = [...new Set(scopes.map((s) => s.trim()).filter(Boolean))];
  const label = unique.length > 0 ? unique.map((s) => `'${s}'`).join(", ") : "required";
  return `Mint or update your YARBA Agent Token with ${label} scope in YARBA Settings -> Agent Tokens, then update YARBA_AGENT_TOKEN, ~/.ops/yarba.token, or ~/.ops/yarba.env (mode 0600; hot-reloaded on the next call without restart). Never paste the token into chat.`;
}

const PORTFOLIO_DROPPED_KEYS = new Set([
  "instructions",
  "token",
  "password",
  "profile_picture_url",
  "profilePictureUrl",
  "avatar_url",
  "avatarUrl",
  "avatar_base64",
  "avatarBase64",
]);

export const RESUME_TEMPLATES = ["classic", "editorial", "minimal", "modern", "academic"] as const;
export type ResumeTemplateId = (typeof RESUME_TEMPLATES)[number];
export type TargetPages = 1 | 2;
export type YarbaTokenSource = "env" | "file" | "env_file" | null;
export type PortfolioWriteReadiness = boolean | "unknown";

export interface YarbaDiscovery {
  reachable: boolean;
  serverName: string | null;
  version: string | null;
  protocolVersion: string | null;
  tools: string[];
}

export interface YarbaStatus {
  ready: boolean;
  source: YarbaTokenSource;
  host: string;
  endpoint: string;
  portfolioWriteReady: PortfolioWriteReadiness;
  scopes?: string[];
  missingScopes?: string[];
  remediation?: string;
  discovery?: YarbaDiscovery;
}

export interface PortfolioPersonalInfo {
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  location?: string | null;
  linkedin?: string | null;
  github?: string | null;
  website?: string | null;
  [key: string]: unknown;
}

export interface PortfolioSection {
  id?: string;
  type: string;
  title?: string;
  [key: string]: unknown;
}

export const PORTFOLIO_SECTION_OPS = ["patch", "create", "upsert", "delete"] as const;
export type PortfolioSectionOp = (typeof PORTFOLIO_SECTION_OPS)[number];

export const PORTFOLIO_SECTION_LAYOUTS = [
  "summary",
  "grouped_tags",
  "timeline",
  "bullets",
] as const;
export type PortfolioSectionLayout = (typeof PORTFOLIO_SECTION_LAYOUTS)[number];

export const PORTFOLIO_ITEM_OPS = ["patch", "replace", "append", "insert", "delete"] as const;
export type PortfolioItemOp = (typeof PORTFOLIO_ITEM_OPS)[number];

export const PORTFOLIO_BULLET_OPS = ["append", "insert", "replace", "delete"] as const;
export type PortfolioBulletOp = (typeof PORTFOLIO_BULLET_OPS)[number];

export const MAX_PORTFOLIO_OUTPUT_CHARS = 55_000;

export interface PortfolioContent {
  personalInformation: PortfolioPersonalInfo;
  lifeStory: string | null;
  sections: PortfolioSection[];
  truncated: boolean;
  totalSections?: number | undefined;
  totalMatchedSections?: number | undefined;
  offset?: number | undefined;
  includedSections?: string[] | undefined;
  remainingSections?: string[] | undefined;
  truncatedSections?: string[] | undefined;
  nextOffset?: number | null | undefined;
  nextCallHint?: string | undefined;
}

export interface PortfolioQueryOptions {
  section?: string | undefined;
  sections?: string[] | undefined;
  summaryOnly?: boolean | undefined;
  offset?: number | undefined;
  maxSections?: number | undefined;
  maxChars?: number | undefined;
}

export interface PortfolioSummaryItem {
  id?: string | undefined;
  title?: string | undefined;
}

export interface PortfolioSectionSummary {
  id?: string | undefined;
  key?: string | undefined;
  type: string;
  title?: string | undefined;
  itemCount: number;
  items: PortfolioSummaryItem[];
  itemsTruncated?: boolean | undefined;
}

export interface PortfolioSummaryContent {
  personalInformation: PortfolioPersonalInfo;
  lifeStory: null;
  hasLifeStory: boolean;
  summaryOnly: true;
  totalSections: number;
  sections: PortfolioSectionSummary[];
  truncated: boolean;
}

export interface PortfolioUpdateResult extends PortfolioContent {
  updatedAt: string | null;
}

export interface PortfolioPersonalInfoPatch {
  fullName?: string | undefined;
  email?: string | undefined;
  phone?: string | undefined;
  address?: string | undefined;
  linkedin?: string | undefined;
  github?: string | undefined;
  website?: string | undefined;
  calendlyUrl?: string | undefined;
}

export interface PortfolioGroupInput {
  label?: string | undefined;
  tags?: string[] | undefined;
}

export interface PortfolioEntryInput {
  title?: string | undefined;
  subtitle?: string | undefined;
  location?: string | undefined;
  period?: string | undefined;
  startDate?: string | undefined;
  endDate?: string | undefined;
  current?: boolean | undefined;
  url?: string | undefined;
  meta?: string | undefined;
  description?: string | undefined;
  bullets?: string[] | undefined;
}

export interface PortfolioBulletPatch {
  op: PortfolioBulletOp;
  index?: number | undefined;
  text?: string | undefined;
}

export interface PortfolioEntryPatch extends PortfolioEntryInput {
  op?: PortfolioItemOp | undefined;
  index?: number | undefined;
  bulletPatches?: PortfolioBulletPatch[] | undefined;
}

export interface PortfolioGroupPatch {
  op?: PortfolioItemOp | undefined;
  index?: number | undefined;
  matchLabel?: string | undefined;
  label?: string | undefined;
  tags?: string[] | undefined;
  addTags?: string[] | undefined;
  removeTags?: string[] | undefined;
}

export interface PortfolioSectionPatch {
  op?: PortfolioSectionOp | undefined;
  id?: string | undefined;
  title?: string | undefined;
  layout?: PortfolioSectionLayout | undefined;
  order?: number | undefined;
  enabled?: boolean | undefined;
  text?: string | undefined;
  groups?: PortfolioGroupInput[] | undefined;
  entries?: PortfolioEntryInput[] | undefined;
  entryPatches?: PortfolioEntryPatch[] | undefined;
  groupPatches?: PortfolioGroupPatch[] | undefined;
}

export interface UpdatePortfolioParams {
  personalInformation?: PortfolioPersonalInfoPatch | undefined;
  lifeStory?: string | undefined;
  sections?: PortfolioSectionPatch[] | undefined;
}

export interface CallYarbaOptions {
  env?: NodeJS.ProcessEnv | undefined;
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

export interface ListResumesParams {
  limit?: number | undefined;
  searchTerm?: string | undefined;
}

export interface GetResumePdfParams {
  force?: boolean | undefined;
  includeBase64?: boolean | undefined;
}

export interface ListApplicationsParams {
  limit?: number | undefined;
  status?: string | undefined;
}

export interface CreateResumeParams {
  jobDescription: string;
  jobDescriptionUrl?: string | undefined;
  templateId?: ResumeTemplateId | undefined;
  targetPages?: TargetPages | undefined;
  compilePdf?: boolean | undefined;
  includePdfBase64?: boolean | undefined;
}

export interface FitResumePagesParams {
  resumeId: string;
  targetPages: TargetPages;
  includePdfBase64?: boolean | undefined;
}

export interface RegenerateResumeParams {
  resumeId: string;
  generatePdf?: boolean | undefined;
  verifyPdf?: boolean | undefined;
  fitPages?: TargetPages | undefined;
  idempotencyKey?: string | undefined;
}

export interface RegenerateResumeOptions extends CallYarbaOptions {
  pollIntervalMs?: number | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface RegenerateResumeResult {
  resumeId: string;
  jobId: string | null;
  status: string;
  transport: "mcp" | "rest";
  pdfReady: boolean;
  pdfVerified: boolean;
  pdfBytes: number | null;
  pdfUrl: string | null;
  filename: string | null;
  pageFit?: unknown;
}

export interface CreateCoverLetterParams {
  resumeId: string;
  generatePdf?: boolean | undefined;
}

export interface SaveResumePdfParams {
  force?: boolean | undefined;
  allowedRoots?: string[] | undefined;
}

export interface SaveResumePdfResult {
  resumeId: string;
  path: string;
  filename: string;
  sizeBytes: number;
  pdfUrl: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveOpsHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPS_HOME?.trim() || opsHome();
}

/** Path to the live YARBA agent token file (`~/.ops/yarba.token`, honoring `OPS_HOME`). */
export function yarbaTokenPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOpsHome(env), "yarba.token");
}

/** Path to the dotenv-formatted YARBA file (`~/.ops/yarba.env`, honoring `OPS_HOME`). */
export function yarbaEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(resolveOpsHome(env), "yarba.env");
}

function stripBearer(raw: string): string {
  const trimmed = raw.trim();
  const token = trimmed.toLowerCase().startsWith("bearer ") ? trimmed.slice(7).trim() : trimmed;
  if (!token) return "";
  for (let i = 0; i < token.length; i += 1) {
    const code = token.charCodeAt(i);
    if (code < 32 || code === 127) {
      throw new ToolError("YARBA agent token contains invalid control characters");
    }
  }
  return token;
}

function readTokenFile(filePath: string): string {
  try {
    return readFileSync(filePath, "utf8").trim();
  } catch {
    return "";
  }
}

/** Parse `YARBA_AGENT_TOKEN=...` from a dotenv file (e.g. provisioned by `bitwarden_inject_env`). */
export function readTokenFromEnvFile(filePath: string): string {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^(?:export\s+)?YARBA_AGENT_TOKEN\s*=\s*(.*)$/.exec(trimmed);
    if (!match) continue;
    let val = (match[1] ?? "").trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    if (val) return val;
  }
  return "";
}

function resolveToken(env: NodeJS.ProcessEnv = process.env): {
  token: string | null;
  source: YarbaTokenSource;
} {
  const envToken = stripBearer(env.YARBA_AGENT_TOKEN ?? "");
  if (envToken) return { token: envToken, source: "env" };
  const fileToken = stripBearer(readTokenFile(yarbaTokenPath(env)));
  if (fileToken) return { token: fileToken, source: "file" };
  const envFileToken = stripBearer(readTokenFromEnvFile(yarbaEnvPath(env)));
  if (envFileToken) return { token: envFileToken, source: "env_file" };
  return { token: null, source: null };
}

/**
 * Resolve and normalize the YARBA Streamable HTTP MCP endpoint.
 * Defaults to `https://api.yarba.app/mcp`; overrides via `YARBA_API_URL` must use HTTPS
 * (or HTTP on `localhost`/`127.0.0.1`) with no embedded credentials.
 */
export function resolveYarbaEndpoint(env: NodeJS.ProcessEnv = process.env): {
  endpoint: string;
  host: string;
} {
  const raw = env.YARBA_API_URL?.trim() || DEFAULT_MCP_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError("YARBA_API_URL is not a valid URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && local))
  ) {
    throw new ToolError(
      "YARBA_API_URL must be https, or http on localhost, without embedded credentials",
    );
  }
  const cleanPath = url.pathname.replace(/\/+$/, "");
  url.pathname = cleanPath.endsWith(MCP_PATH) ? cleanPath : `${cleanPath}${MCP_PATH}`;
  url.search = "";
  url.hash = "";
  return { endpoint: url.toString(), host: url.host };
}

function scrubToken(text: string, token: string | null): string {
  if (!token) return text;
  return text.split(token).join("[REDACTED]");
}

function cleanString(value: string, max: number, truncated?: { value: boolean }): string {
  let clean = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    const keep = code === 9 || code === 10 || code === 13;
    clean += (code < 32 && !keep) || code === 127 ? " " : char;
  }
  clean = clean.trim();
  if (clean.length > max) {
    if (truncated) truncated.value = true;
    return `${clean.slice(0, max)}…`;
  }
  return clean;
}

function optionalString(
  value: unknown,
  max: number,
  truncated?: { value: boolean },
): string | null {
  if (typeof value !== "string") return null;
  const text = cleanString(value, max, truncated);
  return text.length > 0 ? text : null;
}

function toCamelKey(key: string): string {
  return key.replace(/_([a-zA-Z0-9])/g, (_match, char: string) => char.toUpperCase());
}

function portfolioStringLimit(keyHint: string, inArray: boolean): number {
  if (/^(?:life_?story|summary|default_?summary|text|content|bio|narrative)$/i.test(keyHint)) {
    return PORTFOLIO_STORY;
  }
  if (
    inArray ||
    /(?:bullet|responsibilit|highlight|description|explanation|achievement|note)/i.test(keyHint)
  ) {
    return PORTFOLIO_BULLET;
  }
  return PORTFOLIO_SHORT;
}

function sanitizePortfolioValue(
  value: unknown,
  truncated: { value: boolean },
  depth: number,
  keyHint: string,
  inArray: boolean,
): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    return cleanString(value, portfolioStringLimit(keyHint, inArray), truncated);
  }
  if (Array.isArray(value)) {
    if (depth >= PORTFOLIO_MAX_DEPTH) {
      truncated.value = true;
      return [];
    }
    if (value.length > PORTFOLIO_MAX_ITEMS) truncated.value = true;
    return value
      .slice(0, PORTFOLIO_MAX_ITEMS)
      .map((item) => sanitizePortfolioValue(item, truncated, depth + 1, keyHint, true));
  }
  if (isRecord(value)) {
    if (depth >= PORTFOLIO_MAX_DEPTH) {
      truncated.value = true;
      return {};
    }
    const entries = Object.entries(value).filter(([k]) => !PORTFOLIO_DROPPED_KEYS.has(k));
    if (entries.length > PORTFOLIO_MAX_KEYS) truncated.value = true;
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries.slice(0, PORTFOLIO_MAX_KEYS)) {
      const cleanKey = cleanString(k, 80, truncated);
      if (!cleanKey || PORTFOLIO_DROPPED_KEYS.has(cleanKey)) continue;
      out[cleanKey] = sanitizePortfolioValue(v, truncated, depth + 1, cleanKey, false);
    }
    return out;
  }
  return null;
}

function sanitizeMcpValue(
  value: unknown,
  depth = 0,
  preserveRawKeys: ReadonlySet<string> = new Set(),
): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return cleanString(value, MCP_MAX_STRING);
  if (Array.isArray(value)) {
    if (depth >= MCP_MAX_DEPTH) return [];
    return value
      .slice(0, MCP_MAX_ITEMS)
      .map((item) => sanitizeMcpValue(item, depth + 1, preserveRawKeys));
  }
  if (isRecord(value)) {
    if (depth >= MCP_MAX_DEPTH) return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value).slice(0, MCP_MAX_KEYS)) {
      const cleanKey = cleanString(k, 120);
      if (!cleanKey) continue;
      if (preserveRawKeys.has(cleanKey) && typeof v === "string") {
        out[cleanKey] = v;
      } else {
        out[cleanKey] = sanitizeMcpValue(v, depth + 1, preserveRawKeys);
      }
    }
    return out;
  }
  return null;
}

/**
 * Parse and sanitize `get_portfolio` output while preserving dynamic `sections[]`
 * (`summary`, `grouped_tags`, `timeline`, `bullets`, and custom section types).
 * Drops unknown top-level fields and strips control characters.
 */
export function parsePortfolio(body: unknown): PortfolioContent {
  if (!isRecord(body)) {
    throw new ToolError("portfolio response was not an object");
  }
  const truncated = { value: false };
  const rawPersonal = isRecord(body.personal_information) ? body.personal_information : {};
  const personalInformation: PortfolioPersonalInfo = {};
  const personalEntries = Object.entries(rawPersonal).filter(
    ([k]) => !PORTFOLIO_DROPPED_KEYS.has(k),
  );
  if (personalEntries.length > PORTFOLIO_MAX_KEYS) truncated.value = true;
  for (const [key, val] of personalEntries.slice(0, PORTFOLIO_MAX_KEYS)) {
    const camel = toCamelKey(cleanString(key, 80, truncated));
    if (!camel || PORTFOLIO_DROPPED_KEYS.has(camel)) continue;
    personalInformation[camel] =
      typeof val === "string"
        ? optionalString(val, PORTFOLIO_SHORT, truncated)
        : sanitizePortfolioValue(val, truncated, 1, camel, false);
  }

  const lifeStory = optionalString(body.life_story, PORTFOLIO_STORY, truncated);

  const rawSections = Array.isArray(body.sections) ? body.sections : [];
  if (rawSections.length > PORTFOLIO_MAX_SECTIONS) truncated.value = true;
  const sections: PortfolioSection[] = [];
  for (const entry of rawSections.slice(0, PORTFOLIO_MAX_SECTIONS)) {
    if (!isRecord(entry)) continue;
    const sanitized = sanitizePortfolioValue(entry, truncated, 1, "section", false);
    if (!isRecord(sanitized)) continue;
    const sectionType = optionalString(sanitized.type, 80, truncated) ?? "unknown";
    sections.push({
      ...sanitized,
      type: sectionType,
    });
  }

  return {
    personalInformation,
    lifeStory,
    sections,
    truncated: truncated.value,
  };
}

function parseToolListItems(rawTools: unknown): string[] {
  if (!Array.isArray(rawTools)) return [];
  const tools: string[] = [];
  for (const item of rawTools.slice(0, 50)) {
    if (typeof item === "string") {
      const name = cleanString(item, 80);
      if (name) tools.push(name);
    } else if (isRecord(item) && typeof item.name === "string") {
      const name = cleanString(item.name, 80);
      if (name) tools.push(name);
    }
  }
  return tools;
}

function parseExplicitScopes(raw: unknown): string[] | null {
  const values: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw.slice(0, 50)) {
      if (typeof item === "string") {
        const cleaned = cleanString(item, 80);
        if (cleaned) values.push(cleaned);
      }
    }
    return [...new Set(values)];
  }
  if (typeof raw === "string" && raw.trim()) {
    for (const part of raw.split(/[\s,]+/)) {
      const cleaned = cleanString(part, 80);
      if (cleaned) values.push(cleaned);
    }
    return [...new Set(values)];
  }
  return null;
}

function extractScopesFromHeaders(headers: Headers): string[] | null {
  for (const name of ["x-yarba-scopes", "x-token-scopes", "x-oauth-scopes"]) {
    const val = headers.get(name);
    if (val?.trim()) {
      return parseExplicitScopes(val);
    }
  }
  return null;
}

function inferScopesFromAuthorizedTools(tools: readonly string[]): string[] {
  const authorized = new Set(tools);
  const scopes: string[] = [];
  for (const [scope, toolNames] of MCP_TOOL_SCOPE_MAP) {
    if (toolNames.some((toolName) => authorized.has(toolName))) {
      scopes.push(scope);
    }
  }
  return scopes;
}

interface DiscoveryProbeResult {
  discovery: YarbaDiscovery;
  explicitScopes: string[] | null;
}

async function probeDiscovery(
  endpoint: string,
  fetchImpl: typeof fetch,
): Promise<DiscoveryProbeResult> {
  const unreachable: YarbaDiscovery = {
    reachable: false,
    serverName: null,
    version: null,
    protocolVersion: null,
    tools: [],
  };
  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch {
    return { discovery: unreachable, explicitScopes: null };
  }
  if (!res.ok) return { discovery: unreachable, explicitScopes: null };
  const headerScopes = extractScopesFromHeaders(res.headers);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { discovery: unreachable, explicitScopes: headerScopes };
  }
  if (!isRecord(body)) return { discovery: unreachable, explicitScopes: headerScopes };
  const bodyScopes = parseExplicitScopes(body.scopes);
  return {
    discovery: {
      reachable: true,
      serverName: optionalString(body.name, 80),
      version: optionalString(body.version, 40),
      protocolVersion: optionalString(body.protocolVersion, 40),
      tools: parseToolListItems(body.tools),
    },
    explicitScopes: bodyScopes ?? headerScopes,
  };
}

type TokenCapabilityProbe =
  | { kind: "explicit_scopes"; scopes: string[] }
  | { kind: "authorized_tools"; tools: string[]; scopes: string[] }
  | { kind: "rejected"; status: number }
  | { kind: "unknown" };

async function probeTokenCapabilities(
  endpoint: string,
  token: string,
  fetchImpl: typeof fetch,
): Promise<TokenCapabilityProbe> {
  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
  } catch {
    return { kind: "unknown" };
  }

  if (res.status === 401 || res.status === 403) {
    return { kind: "rejected", status: res.status };
  }
  if (!res.ok) return { kind: "unknown" };

  const headerScopes = extractScopesFromHeaders(res.headers);
  if (headerScopes) {
    return { kind: "explicit_scopes", scopes: headerScopes };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: "unknown" };
  }
  if (!isRecord(body) || body.jsonrpc !== "2.0" || !isRecord(body.result)) {
    return { kind: "unknown" };
  }

  const metaScopes = isRecord(body.result._meta)
    ? parseExplicitScopes(body.result._meta.scopes)
    : null;
  const directScopes = parseExplicitScopes(body.result.scopes) ?? metaScopes;
  if (directScopes) {
    return { kind: "explicit_scopes", scopes: directScopes };
  }

  if (Array.isArray(body.result.tools)) {
    const tools = parseToolListItems(body.result.tools);
    return {
      kind: "authorized_tools",
      tools,
      scopes: inferScopesFromAuthorizedTools(tools),
    };
  }

  return { kind: "unknown" };
}

/**
 * Check YARBA token readiness (`YARBA_AGENT_TOKEN`, `~/.ops/yarba.token`, or `~/.ops/yarba.env`),
 * resolved MCP endpoint, live `GET /mcp` discovery metadata, and authenticated `tools/list`
 * scope preflight (`portfolioWriteReady`, `scopes`, `missingScopes`, `remediation`).
 * Never throws when offline and never returns the token.
 */
export async function yarbaStatus(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  options: { probe?: boolean | undefined } = {},
): Promise<YarbaStatus> {
  const { endpoint, host } = resolveYarbaEndpoint(env);
  const { token, source } = resolveToken(env);

  if (token === null) {
    const status: YarbaStatus = {
      ready: false,
      source,
      host,
      endpoint,
      portfolioWriteReady: false,
      missingScopes: ["profiles:write"],
      remediation: MISSING_TOKEN_REMEDIATION,
    };
    if (options.probe !== false) {
      const { discovery } = await probeDiscovery(endpoint, fetchImpl);
      status.discovery = discovery;
    }
    return status;
  }

  if (options.probe === false) {
    return {
      ready: true,
      source,
      host,
      endpoint,
      portfolioWriteReady: "unknown",
    };
  }

  const [{ discovery, explicitScopes: discoveryScopes }, capProbe] = await Promise.all([
    probeDiscovery(endpoint, fetchImpl),
    probeTokenCapabilities(endpoint, token, fetchImpl),
  ]);

  const status: YarbaStatus = {
    ready: true,
    source,
    host,
    endpoint,
    portfolioWriteReady: "unknown",
    discovery,
  };

  switch (capProbe.kind) {
    case "explicit_scopes": {
      status.scopes = capProbe.scopes;
      const writable = capProbe.scopes.includes("profiles:write") || capProbe.scopes.includes("*");
      status.portfolioWriteReady = writable;
      if (!writable) {
        status.missingScopes = ["profiles:write"];
        status.remediation = `Configured YARBA Agent Token is missing the 'profiles:write' scope required by yarba_portfolio_update. ${formatMissingScopeRemediation(["profiles:write"])}`;
      }
      break;
    }
    case "authorized_tools": {
      status.scopes = capProbe.scopes;
      const writable = capProbe.tools.includes("update_portfolio");
      if (writable) {
        status.portfolioWriteReady = true;
      } else if (discovery.tools.includes("update_portfolio") || capProbe.tools.length > 0) {
        status.portfolioWriteReady = false;
        status.missingScopes = ["profiles:write"];
        status.remediation = `Configured YARBA Agent Token is missing the 'profiles:write' scope required by yarba_portfolio_update. ${formatMissingScopeRemediation(["profiles:write"])}`;
      }
      break;
    }
    case "rejected": {
      status.portfolioWriteReady = false;
      status.missingScopes = ["profiles:write"];
      status.remediation = REJECTED_TOKEN_REMEDIATION;
      break;
    }
    case "unknown": {
      if (discoveryScopes) {
        status.scopes = discoveryScopes;
        const writable =
          discoveryScopes.includes("profiles:write") || discoveryScopes.includes("*");
        status.portfolioWriteReady = writable;
        if (!writable) {
          status.missingScopes = ["profiles:write"];
          status.remediation = `Configured YARBA Agent Token is missing the 'profiles:write' scope required by yarba_portfolio_update. ${formatMissingScopeRemediation(["profiles:write"])}`;
        }
      }
      break;
    }
    default: {
      const _exhaustive: never = capProbe;
      return _exhaustive;
    }
  }

  return status;
}

function extractErrorDetail(rawText: string, token: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      if (isRecord(parsed.error) && typeof parsed.error.message === "string") {
        return cleanString(scrubToken(parsed.error.message, token), 300);
      }
      if (typeof parsed.detail === "string") {
        return cleanString(scrubToken(parsed.detail, token), 300);
      }
      if (typeof parsed.message === "string") {
        return cleanString(scrubToken(parsed.message, token), 300);
      }
      if (typeof parsed.error === "string") {
        return cleanString(scrubToken(parsed.error, token), 300);
      }
    }
  } catch {
    // Non-JSON error bodies are omitted to avoid surfacing raw HTML pages.
  }
  return "";
}

function extractToolErrorText(rawText: string, token: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return "tool call failed";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return cleanString(scrubToken(parsed.error, token), 500);
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return cleanString(scrubToken(parsed.message, token), 500);
      }
      if (typeof parsed.detail === "string" && parsed.detail.trim()) {
        return cleanString(scrubToken(parsed.detail, token), 500);
      }
    }
  } catch {
    // Plain-text tool error message from MCP server.
  }
  return cleanString(scrubToken(trimmed, token), 500);
}

const DEFAULT_TOOL_REQUIRED_SCOPE: Readonly<Record<string, string>> = {
  get_portfolio: "profiles:read",
  update_portfolio: "profiles:write",
  list_resume_templates: "resumes:read",
  list_resumes: "resumes:read",
  get_resume: "resumes:read",
  get_resume_pdf: "resumes:read",
  create_resume: "resumes:write",
  regenerate_resume: "resumes:write",
  fit_resume_pages: "resumes:write",
  create_cover_letter: "cover_letters:write",
  list_applications: "applications:read",
};

function enrichScopeError(toolName: string, message: string): string {
  const mentioned = [...new Set((message.match(KNOWN_SCOPE_RE) ?? []).map((s) => s.toLowerCase()))];
  const looksLikeMissingScope = /missing (?:required )?scope|insufficient scope/i.test(message);
  if (!looksLikeMissingScope && mentioned.length === 0) {
    return message;
  }
  const fallbackScope = DEFAULT_TOOL_REQUIRED_SCOPE[toolName];
  const scopes = mentioned.length > 0 ? mentioned : fallbackScope ? [fallbackScope] : [];
  const trimmed = message.replace(/[.!\s]+$/, "");
  return `${trimmed}. ${formatMissingScopeRemediation(scopes)}`;
}
/**
 * Call a tool on YARBA's Streamable HTTP MCP server (`POST /mcp`, JSON-RPC 2.0).
 * Reads `YARBA_AGENT_TOKEN` or `~/.ops/yarba.token` fresh on every call.
 */
export async function callYarbaMcpTool<T = unknown>(
  name: string,
  args: Record<string, unknown> = {},
  options: CallYarbaOptions = {},
): Promise<T> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const { endpoint, host } = resolveYarbaEndpoint(env);
  const { token } = resolveToken(env);
  if (!token) {
    throw new ToolError(
      "YARBA is not configured. Set YARBA_AGENT_TOKEN or save your YARBA Agent Token to ~/.ops/yarba.token (mode 0600, takes effect immediately without restart). Never paste the token into chat.",
    );
  }

  let res: Response;
  try {
    res = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ToolError(
        `${host} timed out calling ${name} after ${Math.round(timeoutMs / 1000)}s`,
      );
    }
    throw new ToolError(`${host} unreachable`);
  }

  if (!res.ok) {
    let rawBody = "";
    try {
      rawBody = await res.text();
    } catch {
      rawBody = "";
    }
    const detail = extractErrorDetail(rawBody, token);
    if (res.status === 401) {
      throw new ToolError(
        `${host} rejected the YARBA agent token (HTTP 401). Set YARBA_AGENT_TOKEN or save a valid token to ~/.ops/yarba.token (mode 0600).`,
      );
    }
    if (res.status === 403) {
      const base = `${host} denied access to ${name} (HTTP 403)${detail ? `: ${detail}` : ""}`;
      if (
        /missing (?:required )?scope|insufficient scope/i.test(detail) ||
        KNOWN_SCOPE_RE.test(detail)
      ) {
        KNOWN_SCOPE_RE.lastIndex = 0;
        throw new ToolError(enrichScopeError(name, base));
      }
      KNOWN_SCOPE_RE.lastIndex = 0;
      throw new ToolError(`${base}. Check your YARBA agent token scopes.`);
    }
    throw new ToolError(`${host} returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new ToolError(`${host} returned invalid JSON`);
  }

  if (!isRecord(body)) {
    throw new ToolError(`${host} returned invalid JSON-RPC response`);
  }
  if (isRecord(body.error)) {
    const code = typeof body.error.code === "number" ? body.error.code : undefined;
    const msg =
      typeof body.error.message === "string"
        ? cleanString(scrubToken(body.error.message, token), 400)
        : "unknown error";
    throw new ToolError(`YARBA MCP error${code !== undefined ? ` (${code})` : ""}: ${msg}`);
  }

  const result = body.result;
  if (!isRecord(result)) {
    throw new ToolError(`${host} returned malformed MCP tool result`);
  }

  const textParts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
        textParts.push(block.text);
      }
    }
  }
  const rawText = textParts.join("\n").trim();

  if (result.isError === true) {
    const errText = extractToolErrorText(rawText, token);
    throw new ToolError(enrichScopeError(name, `YARBA ${name} failed: ${errText}`));
  }

  if (!rawText) {
    if (result.structuredContent !== undefined) return result.structuredContent as T;
    return {} as T;
  }

  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new ToolError(`${host} returned invalid JSON in ${name} result`);
  }
}

export function requireResumeId(resumeId: string): string {
  const trimmed = resumeId.trim();
  if (!RESUME_ID_RE.test(trimmed)) {
    throw new ToolError(
      "resumeId must be a 24-character hex id or 8-64 alphanumeric/underscore/hyphen characters",
    );
  }
  return trimmed;
}

function validateHttpUrl(raw: string, field: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ToolError(`${field} must be a valid http:// or https:// URL`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new ToolError(`${field} must use http:// or https:// without embedded credentials`);
  }
  return url.toString();
}

function requireTargetPages(targetPages: number): TargetPages {
  if (targetPages !== 1 && targetPages !== 2) {
    throw new ToolError("targetPages must be 1 or 2");
  }
  return targetPages;
}

function requireLimit(limit: number | undefined, field: string): number | undefined {
  if (limit === undefined) return undefined;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new ToolError(`${field} must be an integer between 1 and 50`);
  }
  return limit;
}

function stripOptionalBase64(data: unknown, keepBase64: boolean): unknown {
  if (!isRecord(data)) return sanitizeMcpValue(data);
  if (keepBase64) {
    return sanitizeMcpValue(data, 0, new Set(["pdf_base64"]));
  }
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === "pdf_base64") continue;
    copy[k] = v;
  }
  return sanitizeMcpValue(copy);
}

const PORTFOLIO_SUMMARY_ITEM_LIMIT = 10;
const PORTFOLIO_SUMMARY_TITLE_MAX = 100;

function sectionMatchesFilters(section: PortfolioSection, filters: readonly string[]): boolean {
  if (filters.length === 0) return true;
  const candidates = [
    section.id,
    section.key,
    section.slug,
    section.title,
    section.name,
    section.type,
    section.layout,
  ]
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.toLowerCase());
  return filters.some((needle) => candidates.some((candidate) => candidate.includes(needle)));
}

function firstCompactText(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) {
      return cleanString(val, PORTFOLIO_SUMMARY_TITLE_MAX);
    }
  }
  return undefined;
}

function summarizeSectionItem(raw: unknown): PortfolioSummaryItem | null {
  if (typeof raw === "string") {
    const title = cleanString(raw, PORTFOLIO_SUMMARY_TITLE_MAX);
    return title ? { title } : null;
  }
  if (!isRecord(raw)) return null;
  const id = firstCompactText(raw, ["id", "_id", "key", "slug"]);
  const title = firstCompactText(raw, [
    "title",
    "label",
    "category",
    "name",
    "role",
    "degree",
    "heading",
  ]);
  if (!id && !title) return null;
  return {
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
  };
}

function summarizePortfolioSection(section: PortfolioSection): PortfolioSectionSummary {
  const rawList = Array.isArray(section.entries)
    ? section.entries
    : Array.isArray(section.items)
      ? section.items
      : Array.isArray(section.groups)
        ? section.groups
        : Array.isArray(section.bullets)
          ? section.bullets
          : [];
  const itemCount = rawList.length;
  const items: PortfolioSummaryItem[] = [];
  for (const raw of rawList.slice(0, PORTFOLIO_SUMMARY_ITEM_LIMIT)) {
    const compact = summarizeSectionItem(raw);
    if (compact) items.push(compact);
  }
  const id = typeof section.id === "string" && section.id ? section.id : undefined;
  const key = typeof section.key === "string" && section.key ? section.key : id;
  const title = typeof section.title === "string" && section.title ? section.title : undefined;
  return {
    ...(id ? { id } : {}),
    ...(key ? { key } : {}),
    type: section.type,
    ...(title ? { title } : {}),
    itemCount,
    items,
    ...(rawList.length > PORTFOLIO_SUMMARY_ITEM_LIMIT ? { itemsTruncated: true } : {}),
  };
}

function portfolioSectionIdentifier(section: PortfolioSection, fallbackIndex: number): string {
  for (const candidate of [section.id, section.key, section.title, section.type]) {
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  return `section_${fallbackIndex}`;
}

function trimOversizedSectionToFit(
  section: PortfolioSection,
  measureWithSection: (candidate: PortfolioSection) => number,
  maxChars: number,
): PortfolioSection {
  const listKey = (["entries", "items", "groups", "bullets"] as const).find((k) =>
    Array.isArray(section[k]),
  );
  if (listKey) {
    const arr = section[listKey] as unknown[];
    let lo = 0;
    let hi = arr.length;
    let best: PortfolioSection = { ...section, [listKey]: [] };
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate: PortfolioSection = {
        ...section,
        [listKey]: arr.slice(0, mid),
        totalItemsInSection: arr.length,
        returnedItemsInSection: mid,
      };
      if (measureWithSection(candidate) <= maxChars) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }
  if (typeof section.text === "string" && section.text.length > 200) {
    const nextLen = Math.max(200, Math.floor(section.text.length / 2));
    return { ...section, text: `${section.text.slice(0, nextLen)}...` };
  }
  return section;
}

function requireNonNegativeInt(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0) {
    throw new ToolError(`${field} must be a non-negative integer`);
  }
  return value;
}

/**
 * Bound a `PortfolioContent` payload to valid, parseable JSON (`<= maxChars`), packing complete
 * sections in order and emitting continuation metadata whenever sections are paginated or trimmed.
 */
export function boundPortfolioContent(
  base: {
    personalInformation: PortfolioPersonalInfo;
    lifeStory: string | null;
    truncated: boolean;
  },
  allMatchedSections: readonly PortfolioSection[],
  totalPortfolioSections: number,
  options: {
    offset?: number | undefined;
    maxSections?: number | undefined;
    maxChars?: number | undefined;
  } = {},
): PortfolioContent {
  const startOffset = requireNonNegativeInt(options.offset, "offset") ?? 0;
  const maxSections =
    options.maxSections !== undefined
      ? requireLimit(options.maxSections, "maxSections")
      : undefined;
  const maxChars = Math.max(4_000, options.maxChars ?? MAX_PORTFOLIO_OUTPUT_CHARS);

  const hasExplicitPageArgs = options.offset !== undefined || options.maxSections !== undefined;
  if (!hasExplicitPageArgs) {
    const fastCandidate: PortfolioContent = {
      personalInformation: base.personalInformation,
      lifeStory: base.lifeStory,
      sections: [...allMatchedSections],
      truncated: base.truncated,
    };
    if (JSON.stringify(fastCandidate, null, 2).length <= maxChars) {
      return fastCandidate;
    }
  }

  const sliced =
    startOffset >= allMatchedSections.length
      ? []
      : allMatchedSections.slice(
          startOffset,
          maxSections !== undefined ? startOffset + maxSections : undefined,
        );

  const buildEnvelope = (
    keptSections: PortfolioSection[],
    truncatedSectionIds: string[],
  ): PortfolioContent => {
    const nextIdx = startOffset + keptSections.length;
    const hasMoreAfter = nextIdx < allMatchedSections.length;
    const nextOffset = hasMoreAfter ? nextIdx : null;
    const includedSections = keptSections.map((sec, idx) =>
      portfolioSectionIdentifier(sec, startOffset + idx),
    );
    const remainingSections = allMatchedSections
      .slice(nextIdx)
      .map((sec, idx) => portfolioSectionIdentifier(sec, nextIdx + idx));
    const isPaginatedOrTrimmed = hasMoreAfter || startOffset > 0 || truncatedSectionIds.length > 0;

    let nextCallHint: string | undefined;
    if (nextOffset !== null) {
      const preview = remainingSections
        .slice(0, 3)
        .map((s) => `"${s}"`)
        .join(", ");
      nextCallHint = `Pass \`offset: ${nextOffset}\` (or \`sections: [${preview}]\` / \`summaryOnly: true\`) to read the remaining ${remainingSections.length} section(s).`;
    } else if (truncatedSectionIds.length > 0) {
      nextCallHint = `Section(s) [${truncatedSectionIds.join(", ")}] had entries trimmed to stay under ${maxChars} characters; pass \`summaryOnly: true\` to inspect all item ids/titles.`;
    }

    // Omit lifeStory on follow-up pages (`offset > 0`) so repeated pagination calls do not waste budget.
    const pageLifeStory = startOffset > 0 ? null : base.lifeStory;

    return {
      personalInformation: base.personalInformation,
      lifeStory: pageLifeStory,
      sections: keptSections,
      truncated: base.truncated || hasMoreAfter || truncatedSectionIds.length > 0,
      ...(isPaginatedOrTrimmed || hasExplicitPageArgs
        ? {
            totalSections: totalPortfolioSections,
            totalMatchedSections: allMatchedSections.length,
            offset: startOffset,
            includedSections,
            remainingSections,
            ...(truncatedSectionIds.length > 0 ? { truncatedSections: truncatedSectionIds } : {}),
            nextOffset,
            ...(nextCallHint ? { nextCallHint } : {}),
          }
        : {}),
    };
  };

  const kept: PortfolioSection[] = [];
  const truncatedSections: string[] = [];

  for (let i = 0; i < sliced.length; i += 1) {
    const sec = sliced[i];
    if (!sec) continue;
    const trial = buildEnvelope([...kept, sec], truncatedSections);
    if (JSON.stringify(trial, null, 2).length <= maxChars) {
      kept.push(sec);
      continue;
    }

    if (kept.length === 0) {
      const secId = portfolioSectionIdentifier(sec, startOffset);
      const nextTruncated = [...truncatedSections, secId];
      const trimmed = trimOversizedSectionToFit(
        sec,
        (candidate) => JSON.stringify(buildEnvelope([candidate], nextTruncated), null, 2).length,
        maxChars,
      );
      kept.push(trimmed);
      truncatedSections.push(secId);
    }
    break;
  }

  let envelope = buildEnvelope(kept, truncatedSections);
  if (JSON.stringify(envelope, null, 2).length > maxChars && envelope.lifeStory) {
    const maxStory = Math.max(200, Math.min(envelope.lifeStory.length, 1_000));
    envelope = {
      ...envelope,
      lifeStory: `${envelope.lifeStory.slice(0, maxStory)}...`,
      truncated: true,
    };
  }
  return envelope;
}

/** Apply optional `section` / `sections` filters, `summaryOnly` projection, and JSON size bounding to a parsed portfolio. */
export function applyPortfolioQuery(
  portfolio: PortfolioContent,
  query: PortfolioQueryOptions = {},
): PortfolioContent | PortfolioSummaryContent {
  const rawFilters: string[] = [];
  if (query.section !== undefined) rawFilters.push(query.section);
  if (query.sections !== undefined) rawFilters.push(...query.sections);
  const filters = rawFilters.map((f) => f.trim().toLowerCase()).filter((f) => f.length > 0);

  const matchedSections =
    filters.length > 0
      ? portfolio.sections.filter((section) => sectionMatchesFilters(section, filters))
      : portfolio.sections;

  if (query.summaryOnly) {
    const startOffset = requireNonNegativeInt(query.offset, "offset") ?? 0;
    const maxSections =
      query.maxSections !== undefined ? requireLimit(query.maxSections, "maxSections") : undefined;
    const slicedSummarySections = matchedSections.slice(
      startOffset,
      maxSections !== undefined ? startOffset + maxSections : undefined,
    );
    return {
      personalInformation: portfolio.personalInformation,
      lifeStory: null,
      hasLifeStory: portfolio.lifeStory !== null,
      summaryOnly: true,
      totalSections: portfolio.sections.length,
      sections: slicedSummarySections.map(summarizePortfolioSection),
      truncated:
        portfolio.truncated ||
        startOffset + slicedSummarySections.length < matchedSections.length ||
        slicedSummarySections.some((s) => {
          const listLen = Array.isArray(s.entries)
            ? s.entries.length
            : Array.isArray(s.items)
              ? s.items.length
              : Array.isArray(s.groups)
                ? s.groups.length
                : Array.isArray(s.bullets)
                  ? s.bullets.length
                  : 0;
          return listLen > PORTFOLIO_SUMMARY_ITEM_LIMIT;
        }),
    };
  }

  return boundPortfolioContent(
    {
      personalInformation: portfolio.personalInformation,
      lifeStory: portfolio.lifeStory,
      truncated: portfolio.truncated,
    },
    matchedSections,
    portfolio.sections.length,
    {
      offset: query.offset,
      maxSections: query.maxSections,
      maxChars: query.maxChars,
    },
  );
}

/** Read the published YARBA portfolio via `get_portfolio`. */
export async function getPortfolio(options?: CallYarbaOptions): Promise<PortfolioContent>;
export async function getPortfolio(
  options: CallYarbaOptions & PortfolioQueryOptions,
): Promise<PortfolioContent | PortfolioSummaryContent>;
export async function getPortfolio(
  options: CallYarbaOptions & PortfolioQueryOptions = {},
): Promise<PortfolioContent | PortfolioSummaryContent> {
  const raw = await callYarbaMcpTool<unknown>(
    "get_portfolio",
    {},
    {
      ...options,
      timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS,
    },
  );
  const parsed = parsePortfolio(raw);
  return applyPortfolioQuery(parsed, {
    section: options.section,
    sections: options.sections,
    summaryOnly: options.summaryOnly,
    offset: options.offset,
    maxSections: options.maxSections,
    maxChars: options.maxChars,
  });
}

function mapPersonalInfoPatch(patch: PortfolioPersonalInfoPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (patch.fullName !== undefined) out.full_name = patch.fullName;
  if (patch.email !== undefined) out.email = patch.email;
  if (patch.phone !== undefined) out.phone = patch.phone;
  if (patch.address !== undefined) out.address = patch.address;
  if (patch.linkedin !== undefined) out.linkedin = patch.linkedin;
  if (patch.github !== undefined) out.github = patch.github;
  if (patch.website !== undefined) out.website = patch.website;
  if (patch.calendlyUrl !== undefined) out.calendly_url = patch.calendlyUrl;
  return out;
}

function mapEntryFields(entry: PortfolioEntryInput): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (entry.title !== undefined) out.title = entry.title;
  if (entry.subtitle !== undefined) out.subtitle = entry.subtitle;
  if (entry.location !== undefined) out.location = entry.location;
  if (entry.period !== undefined) out.period = entry.period;
  if (entry.startDate !== undefined) out.start_date = entry.startDate;
  if (entry.endDate !== undefined) out.end_date = entry.endDate;
  if (entry.current !== undefined) out.current = entry.current;
  if (entry.url !== undefined) out.url = entry.url;
  if (entry.meta !== undefined) out.meta = entry.meta;
  if (entry.description !== undefined) out.description = entry.description;
  if (entry.bullets !== undefined) out.bullets = entry.bullets;
  return out;
}

function mapSectionPatch(section: PortfolioSectionPatch): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (section.op !== undefined) out.op = section.op;
  if (section.id !== undefined) out.id = section.id;
  if (section.title !== undefined) out.title = section.title;
  if (section.layout !== undefined) out.layout = section.layout;
  if (section.order !== undefined) out.order = section.order;
  if (section.enabled !== undefined) out.enabled = section.enabled;
  if (section.text !== undefined) out.text = section.text;
  if (section.groups !== undefined) {
    out.groups = section.groups.map((g) => ({
      ...(g.label !== undefined ? { label: g.label } : {}),
      ...(g.tags !== undefined ? { tags: g.tags } : {}),
    }));
  }
  if (section.entries !== undefined) {
    out.entries = section.entries.map(mapEntryFields);
  }
  if (section.entryPatches !== undefined) {
    out.entry_patches = section.entryPatches.map((ep) => ({
      ...mapEntryFields(ep),
      ...(ep.op !== undefined ? { op: ep.op } : {}),
      ...(ep.index !== undefined ? { index: ep.index } : {}),
      ...(ep.bulletPatches !== undefined
        ? {
            bullet_patches: ep.bulletPatches.map((bp) => ({
              op: bp.op,
              ...(bp.index !== undefined ? { index: bp.index } : {}),
              ...(bp.text !== undefined ? { text: bp.text } : {}),
            })),
          }
        : {}),
    }));
  }
  if (section.groupPatches !== undefined) {
    out.group_patches = section.groupPatches.map((gp) => ({
      ...(gp.op !== undefined ? { op: gp.op } : {}),
      ...(gp.index !== undefined ? { index: gp.index } : {}),
      ...(gp.matchLabel !== undefined ? { match_label: gp.matchLabel } : {}),
      ...(gp.label !== undefined ? { label: gp.label } : {}),
      ...(gp.tags !== undefined ? { tags: gp.tags } : {}),
      ...(gp.addTags !== undefined ? { add_tags: gp.addTags } : {}),
      ...(gp.removeTags !== undefined ? { remove_tags: gp.removeTags } : {}),
    }));
  }
  return out;
}

/**
 * Apply non-destructive partial updates to the YARBA portfolio via `update_portfolio`
 * (requires YARBA Agent Token scope `profiles:write`).
 */
export async function updatePortfolio(
  params: UpdatePortfolioParams,
  options: CallYarbaOptions = {},
): Promise<PortfolioUpdateResult> {
  const args: Record<string, unknown> = {};
  if (params.personalInformation !== undefined) {
    const mapped = mapPersonalInfoPatch(params.personalInformation);
    if (Object.keys(mapped).length === 0) {
      throw new ToolError("personalInformation must contain at least one field to update");
    }
    args.personal_information = mapped;
  }
  if (params.lifeStory !== undefined) {
    args.life_story = params.lifeStory;
  }
  if (params.sections !== undefined) {
    if (params.sections.length === 0) {
      throw new ToolError("sections must contain at least one section patch");
    }
    args.sections = params.sections.map(mapSectionPatch);
  }
  if (Object.keys(args).length === 0) {
    throw new ToolError(
      "update_portfolio requires at least one of personalInformation, lifeStory, or sections",
    );
  }

  const raw = await callYarbaMcpTool<unknown>("update_portfolio", args, {
    ...options,
    timeoutMs: options.timeoutMs ?? WRITE_TIMEOUT_MS,
  });
  const parsed = parsePortfolio(raw);
  const updatedAt = isRecord(raw) ? optionalString(raw.updated_at, 80) : null;
  return { ...parsed, updatedAt };
}

/** List available YARBA resume templates via `list_resume_templates`. */
export async function listResumeTemplates(options: CallYarbaOptions = {}): Promise<unknown> {
  const raw = await callYarbaMcpTool<unknown>(
    "list_resume_templates",
    {},
    {
      ...options,
      timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS,
    },
  );
  return sanitizeMcpValue(raw);
}

/** List YARBA resumes via `list_resumes`. */
export async function listResumes(
  params: ListResumesParams = {},
  options: CallYarbaOptions = {},
): Promise<unknown> {
  const limit = requireLimit(params.limit, "limit");
  const args: Record<string, unknown> = {};
  if (limit !== undefined) args.limit = limit;
  if (params.searchTerm !== undefined) {
    const term = params.searchTerm.trim();
    if (term.length < 1 || term.length > 200) {
      throw new ToolError("searchTerm must be between 1 and 200 characters");
    }
    args.search_term = term;
  }
  const raw = await callYarbaMcpTool<unknown>("list_resumes", args, {
    ...options,
    timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS,
  });
  return sanitizeMcpValue(raw);
}

/** Fetch one structured YARBA resume via `get_resume`. */
export async function getResume(
  resumeId: string,
  options: CallYarbaOptions = {},
): Promise<unknown> {
  const id = requireResumeId(resumeId);
  const raw = await callYarbaMcpTool<unknown>(
    "get_resume",
    { resume_id: id },
    {
      ...options,
      timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS,
    },
  );
  return sanitizeMcpValue(raw);
}

/** Fetch YARBA resume PDF metadata (and optionally base64) via `get_resume_pdf`. */
export async function getResumePdf(
  resumeId: string,
  params: GetResumePdfParams = {},
  options: CallYarbaOptions = {},
): Promise<unknown> {
  const id = requireResumeId(resumeId);
  const force = params.force ?? false;
  const includeBase64 = params.includeBase64 ?? false;
  const raw = await callYarbaMcpTool<unknown>(
    "get_resume_pdf",
    {
      resume_id: id,
      force,
      include_base64: includeBase64,
    },
    {
      ...options,
      timeoutMs: options.timeoutMs ?? (force ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS),
    },
  );
  return stripOptionalBase64(raw, includeBase64);
}

/** List YARBA job applications via `list_applications`. */
export async function listApplications(
  params: ListApplicationsParams = {},
  options: CallYarbaOptions = {},
): Promise<unknown> {
  const limit = requireLimit(params.limit, "limit");
  const args: Record<string, unknown> = {};
  if (limit !== undefined) args.limit = limit;
  if (params.status !== undefined) {
    const status = params.status.trim();
    if (!STATUS_FILTER_RE.test(status)) {
      throw new ToolError("status has an invalid format");
    }
    args.status = status;
  }
  const raw = await callYarbaMcpTool<unknown>("list_applications", args, {
    ...options,
    timeoutMs: options.timeoutMs ?? READ_TIMEOUT_MS,
  });
  return sanitizeMcpValue(raw);
}

/** Generate a tailored YARBA resume via `create_resume`. */
export async function createResume(
  params: CreateResumeParams,
  options: CallYarbaOptions = {},
): Promise<unknown> {
  const jd = params.jobDescription.trim();
  if (jd.length < 10) {
    throw new ToolError("jobDescription must be at least 10 characters");
  }
  const args: Record<string, unknown> = {
    job_description: jd,
    compile_pdf: params.compilePdf ?? true,
    include_pdf_base64: params.includePdfBase64 ?? false,
  };
  if (params.jobDescriptionUrl !== undefined) {
    args.job_description_url = validateHttpUrl(params.jobDescriptionUrl, "jobDescriptionUrl");
  }
  if (params.templateId !== undefined) {
    if (!(RESUME_TEMPLATES as readonly string[]).includes(params.templateId)) {
      throw new ToolError(`templateId must be one of: ${RESUME_TEMPLATES.join(", ")}`);
    }
    args.template_id = params.templateId;
  }
  if (params.targetPages !== undefined) {
    args.target_pages = requireTargetPages(params.targetPages);
  }
  const raw = await callYarbaMcpTool<unknown>("create_resume", args, {
    ...options,
    timeoutMs: options.timeoutMs ?? WRITE_TIMEOUT_MS,
  });
  return stripOptionalBase64(raw, params.includePdfBase64 ?? false);
}

/** Refit an existing YARBA resume to 1 or 2 pages via `fit_resume_pages`. */
export async function fitResumePages(
  params: FitResumePagesParams,
  options: CallYarbaOptions = {},
): Promise<unknown> {
  const id = requireResumeId(params.resumeId);
  const targetPages = requireTargetPages(params.targetPages);
  const includePdfBase64 = params.includePdfBase64 ?? false;
  const raw = await callYarbaMcpTool<unknown>(
    "fit_resume_pages",
    {
      resume_id: id,
      target_pages: targetPages,
      include_pdf_base64: includePdfBase64,
    },
    {
      ...options,
      timeoutMs: options.timeoutMs ?? WRITE_TIMEOUT_MS,
    },
  );
  return stripOptionalBase64(raw, includePdfBase64);
}

function resolveApiBaseUrl(endpoint: string): string {
  const url = new URL(endpoint);
  url.pathname = url.pathname.replace(/\/mcp\/?$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function isUnsupportedMcpToolError(err: unknown, toolName: string): boolean {
  if (!(err instanceof ToolError)) return false;
  const msg = err.message;
  if (/returned HTTP 40[45]\b/.test(msg)) return true;
  if (/YARBA MCP error \(-32601\)/i.test(msg)) return true;
  if (
    /unknown tool|tool .* not found|method not found|unsupported tool|not implemented/i.test(msg) &&
    msg.toLowerCase().includes(toolName.toLowerCase())
  ) {
    return true;
  }
  return /unknown tool|tool not found|method not found/i.test(msg);
}

async function callYarbaRestJson<T = unknown>(
  method: "GET" | "POST",
  pathWithQuery: string,
  options: CallYarbaOptions & {
    body?: Record<string, unknown> | undefined;
    headers?: Record<string, string> | undefined;
    scopeOperation?: string | undefined;
  } = {},
): Promise<T> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? WRITE_TIMEOUT_MS;
  const { endpoint, host } = resolveYarbaEndpoint(env);
  const { token } = resolveToken(env);
  if (!token) {
    throw new ToolError(
      "YARBA is not configured. Set YARBA_AGENT_TOKEN or save your YARBA Agent Token to ~/.ops/yarba.token (mode 0600, takes effect immediately without restart). Never paste the token into chat.",
    );
  }
  const url = `${resolveApiBaseUrl(endpoint)}${pathWithQuery}`;
  const reqHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
    ...(options.headers ?? {}),
  };

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method,
      headers: reqHeaders,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ToolError(
        `${host} timed out calling ${method} ${pathWithQuery} after ${Math.round(timeoutMs / 1000)}s`,
      );
    }
    throw new ToolError(`${host} unreachable`);
  }

  if (!res.ok) {
    let rawBody = "";
    try {
      rawBody = await res.text();
    } catch {
      rawBody = "";
    }
    const detail = extractErrorDetail(rawBody, token);
    if (res.status === 401) {
      throw new ToolError(
        `${host} rejected the YARBA agent token (HTTP 401). Set YARBA_AGENT_TOKEN or save a valid token to ~/.ops/yarba.token (mode 0600).`,
      );
    }
    if (res.status === 403) {
      const op = options.scopeOperation ?? "regenerate_resume";
      const base = `${host} denied access to ${method} ${pathWithQuery} (HTTP 403)${detail ? `: ${detail}` : ""}`;
      if (
        /missing (?:required )?scope|insufficient scope/i.test(detail) ||
        KNOWN_SCOPE_RE.test(detail)
      ) {
        KNOWN_SCOPE_RE.lastIndex = 0;
        throw new ToolError(enrichScopeError(op, base));
      }
      KNOWN_SCOPE_RE.lastIndex = 0;
      throw new ToolError(enrichScopeError(op, `${base}. Missing required scope.`));
    }
    throw new ToolError(`${host} returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`);
  }

  try {
    return (await res.json()) as T;
  } catch {
    throw new ToolError(`${host} returned invalid JSON`);
  }
}

async function downloadRestResumePdfBytes(
  resumeId: string,
  options: CallYarbaOptions = {},
): Promise<{ bytes: Buffer; filename: string | null }> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  const { endpoint, host } = resolveYarbaEndpoint(env);
  const { token } = resolveToken(env);
  if (!token) {
    throw new ToolError(
      "YARBA is not configured. Set YARBA_AGENT_TOKEN or save your YARBA Agent Token to ~/.ops/yarba.token (mode 0600).",
    );
  }
  const url = `${resolveApiBaseUrl(endpoint)}/api/v1/resumes/${encodeURIComponent(resumeId)}/pdf/download`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/pdf, application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      throw new ToolError(
        `${host} timed out downloading PDF for resume ${resumeId} after ${Math.round(timeoutMs / 1000)}s`,
      );
    }
    throw new ToolError(`${host} unreachable`);
  }
  if (!res.ok) {
    let rawBody = "";
    try {
      rawBody = await res.text();
    } catch {
      rawBody = "";
    }
    const detail = extractErrorDetail(rawBody, token);
    throw new ToolError(
      `${host} failed to download resume PDF (HTTP ${res.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    const jsonBody: unknown = await res.json();
    if (isRecord(jsonBody) && typeof jsonBody.pdf_base64 === "string") {
      return {
        bytes: decodeValidatedPdf(jsonBody.pdf_base64),
        filename: optionalString(jsonBody.filename, 255),
      };
    }
  }

  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length === 0) {
    throw new ToolError("YARBA returned an empty PDF download payload");
  }
  if (buf.length > PDF_MAX_BYTES) {
    throw new ToolError(`PDF exceeds ${PDF_MAX_BYTES / (1024 * 1024)} MB limit`);
  }
  if (buf.length < 5 || buf.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new ToolError("YARBA returned invalid PDF bytes (missing %PDF- header)");
  }
  const disposition = res.headers.get("content-disposition") ?? "";
  const dispMatch = /filename="?([^";\r\n]+)"?/i.exec(disposition);
  const filename = dispMatch?.[1] ? cleanString(dispMatch[1], 255) : null;
  return { bytes: buf, filename };
}

function extractJobProgress(raw: unknown): {
  jobId: string | null;
  state: string;
  message: string | null;
  resumeId: string | null;
  pdfUrl: string | null;
  filename: string | null;
  pageFit: unknown;
} {
  if (!isRecord(raw)) {
    return {
      jobId: null,
      state: "completed",
      message: null,
      resumeId: null,
      pdfUrl: null,
      filename: null,
      pageFit: undefined,
    };
  }
  const jobId = optionalString(raw.job_id, 120) ?? optionalString(raw.jobId, 120);
  const rawState = optionalString(raw.state, 64) ?? optionalString(raw.status, 64) ?? "completed";
  const nestedResume = isRecord(raw.resume) ? raw.resume : null;
  const resumeId =
    optionalString(raw.resume_id, 80) ??
    optionalString(raw.resumeId, 80) ??
    (nestedResume ? optionalString(nestedResume.resume_id ?? nestedResume.id, 80) : null);
  const pdfUrl =
    optionalString(raw.pdf_url, 2048) ??
    optionalString(raw.pdfUrl, 2048) ??
    (nestedResume ? optionalString(nestedResume.pdf_url, 2048) : null);
  const filename =
    optionalString(raw.filename, 255) ??
    (nestedResume ? optionalString(nestedResume.filename, 255) : null);
  const message =
    optionalString(raw.message, 400) ??
    optionalString(raw.error, 400) ??
    optionalString(raw.reason, 120);
  const pageFit = raw.page_fit !== undefined ? sanitizeMcpValue(raw.page_fit) : undefined;
  return {
    jobId,
    state: rawState.toLowerCase(),
    message,
    resumeId,
    pdfUrl,
    filename,
    pageFit,
  };
}

/**
 * Regenerate an existing YARBA resume via MCP `regenerate_resume` (falling back cleanly to
 * `POST /api/v1/resumes/{resumeId}/regenerate`), wait for queued job completion when a `job_id`
 * is returned, optionally refit pages, and verify `%PDF-` availability when `verifyPdf` is true.
 */
export async function regenerateResume(
  params: RegenerateResumeParams,
  options: RegenerateResumeOptions = {},
): Promise<RegenerateResumeResult> {
  const id = requireResumeId(params.resumeId);
  const fitPages = params.fitPages !== undefined ? requireTargetPages(params.fitPages) : undefined;
  let idempotencyKey: string | undefined;
  if (params.idempotencyKey !== undefined) {
    const trimmedKey = params.idempotencyKey.trim();
    if (!IDEMPOTENCY_KEY_RE.test(trimmedKey)) {
      throw new ToolError(
        "idempotencyKey must be 1 to 128 alphanumeric, dot, underscore, colon, or hyphen characters",
      );
    }
    idempotencyKey = trimmedKey;
  }

  const generatePdf = params.generatePdf ?? true;
  const shouldVerifyPdf = generatePdf ? (params.verifyPdf ?? true) : false;
  const timeoutMs = options.timeoutMs ?? WRITE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;

  let transport: "mcp" | "rest" = "mcp";
  let raw: unknown;

  try {
    raw = await callYarbaMcpTool<unknown>(
      "regenerate_resume",
      {
        resume_id: id,
        generate_pdf: generatePdf,
        include_pdf_base64: false,
        ...(idempotencyKey ? { idempotency_key: idempotencyKey } : {}),
      },
      { ...options, timeoutMs },
    );
  } catch (err) {
    if (!isUnsupportedMcpToolError(err, "regenerate_resume")) {
      throw err;
    }
    transport = "rest";
    raw = await callYarbaRestJson<unknown>(
      "POST",
      `/api/v1/resumes/${encodeURIComponent(id)}/regenerate?generate_pdf=${generatePdf ? "true" : "false"}`,
      {
        ...options,
        timeoutMs,
        scopeOperation: "regenerate_resume",
        ...(idempotencyKey ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
      },
    );
  }

  let progress = extractJobProgress(raw);
  const initialJobId = progress.jobId;

  while (initialJobId && IN_PROGRESS_JOB_STATES.has(progress.state)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new ToolError(
        `YARBA resume regeneration job ${initialJobId} timed out after ${Math.round(timeoutMs / 1000)}s (last state: ${progress.state})`,
      );
    }
    await sleep(Math.min(pollIntervalMs, remaining));
    const stepTimeout = Math.max(1_000, deadline - Date.now());
    let polled: unknown;
    if (transport === "mcp") {
      try {
        polled = await callYarbaMcpTool<unknown>(
          "get_resume_job",
          { job_id: initialJobId, include_pdf_base64: false },
          { ...options, timeoutMs: stepTimeout },
        );
      } catch (err) {
        if (!isUnsupportedMcpToolError(err, "get_resume_job")) throw err;
        polled = await callYarbaRestJson<unknown>(
          "GET",
          `/api/v1/jobs/${encodeURIComponent(initialJobId)}`,
          { ...options, timeoutMs: stepTimeout, scopeOperation: "get_resume" },
        );
      }
    } else {
      polled = await callYarbaRestJson<unknown>(
        "GET",
        `/api/v1/jobs/${encodeURIComponent(initialJobId)}`,
        { ...options, timeoutMs: stepTimeout, scopeOperation: "get_resume" },
      );
    }
    progress = extractJobProgress(polled);
  }

  if (FAILED_JOB_STATES.has(progress.state)) {
    throw new ToolError(
      `YARBA resume regeneration failed (${progress.state})${progress.message ? `: ${progress.message}` : ""}`,
    );
  }

  let pageFit = progress.pageFit;
  if (fitPages !== undefined) {
    const stepTimeout = Math.max(1_000, deadline - Date.now());
    if (transport === "mcp") {
      try {
        pageFit = await fitResumePages(
          { resumeId: id, targetPages: fitPages, includePdfBase64: false },
          { ...options, timeoutMs: stepTimeout },
        );
      } catch (err) {
        if (!isUnsupportedMcpToolError(err, "fit_resume_pages")) throw err;
        const restFit = await callYarbaRestJson<unknown>(
          "POST",
          `/api/v1/resumes/${encodeURIComponent(id)}/fit-pages`,
          {
            ...options,
            timeoutMs: stepTimeout,
            body: { target_pages: fitPages },
            scopeOperation: "fit_resume_pages",
          },
        );
        pageFit = stripOptionalBase64(restFit, false);
      }
    } else {
      const restFit = await callYarbaRestJson<unknown>(
        "POST",
        `/api/v1/resumes/${encodeURIComponent(id)}/fit-pages`,
        {
          ...options,
          timeoutMs: stepTimeout,
          body: { target_pages: fitPages },
          scopeOperation: "fit_resume_pages",
        },
      );
      pageFit = stripOptionalBase64(restFit, false);
    }
  }

  let pdfUrl = progress.pdfUrl;
  let filename = progress.filename;
  let pdfBytes: number | null = null;
  let pdfReady = generatePdf ? Boolean(pdfUrl) : false;
  let pdfVerified = false;

  if (shouldVerifyPdf) {
    const stepTimeout = Math.max(1_000, deadline - Date.now());
    let verifiedViaMcp = false;
    if (transport === "mcp") {
      try {
        const pdfRaw = await callYarbaMcpTool<unknown>(
          "get_resume_pdf",
          { resume_id: id, force: false, include_base64: true },
          { ...options, timeoutMs: stepTimeout },
        );
        if (isRecord(pdfRaw)) {
          pdfUrl = optionalString(pdfRaw.pdf_url, 2048) ?? pdfUrl;
          filename = optionalString(pdfRaw.filename, 255) ?? filename;
          if (typeof pdfRaw.pdf_base64 === "string") {
            const bytes = decodeValidatedPdf(pdfRaw.pdf_base64);
            pdfBytes = bytes.length;
            pdfReady = true;
            pdfVerified = true;
            verifiedViaMcp = true;
          }
        }
      } catch (err) {
        if (!isUnsupportedMcpToolError(err, "get_resume_pdf")) throw err;
      }
    }

    if (!verifiedViaMcp) {
      if (!pdfUrl) {
        const meta = await callYarbaRestJson<unknown>(
          "GET",
          `/api/v1/resumes/${encodeURIComponent(id)}/pdf`,
          { ...options, timeoutMs: stepTimeout, scopeOperation: "get_resume_pdf" },
        );
        if (isRecord(meta)) {
          pdfUrl = optionalString(meta.pdf_url, 2048) ?? pdfUrl;
        }
      }
      const downloaded = await downloadRestResumePdfBytes(id, {
        ...options,
        timeoutMs: stepTimeout,
      });
      pdfBytes = downloaded.bytes.length;
      filename = downloaded.filename ?? filename;
      pdfReady = true;
      pdfVerified = true;
    }
  }

  return {
    resumeId: progress.resumeId ?? id,
    jobId: initialJobId,
    status: progress.state,
    transport,
    pdfReady,
    pdfVerified,
    pdfBytes,
    pdfUrl,
    filename,
    ...(pageFit !== undefined ? { pageFit } : {}),
  };
}

/** Generate a YARBA cover letter for a resume via `create_cover_letter`. */
export async function createCoverLetter(
  params: CreateCoverLetterParams,
  options: CallYarbaOptions = {},
): Promise<unknown> {
  const id = requireResumeId(params.resumeId);
  const generatePdf = params.generatePdf ?? true;
  const raw = await callYarbaMcpTool<unknown>(
    "create_cover_letter",
    {
      resume_id: id,
      generate_pdf: generatePdf,
    },
    {
      ...options,
      timeoutMs: options.timeoutMs ?? WRITE_TIMEOUT_MS,
    },
  );
  return sanitizeMcpValue(raw);
}

function decodeValidatedPdf(rawBase64: unknown): Buffer {
  if (typeof rawBase64 !== "string") {
    throw new ToolError("YARBA did not return pdf_base64 data");
  }
  const compact = rawBase64.replace(/\s+/g, "");
  if (!compact || compact.length % 4 !== 0 || !BASE64_RE.test(compact)) {
    throw new ToolError("YARBA returned invalid base64 PDF payload");
  }
  const estimatedBytes = Math.floor((compact.length * 3) / 4);
  if (estimatedBytes > PDF_MAX_BYTES) {
    throw new ToolError(`PDF exceeds ${PDF_MAX_BYTES / (1024 * 1024)} MB limit`);
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length === 0) {
    throw new ToolError("YARBA returned an empty PDF payload");
  }
  if (bytes.length > PDF_MAX_BYTES) {
    throw new ToolError(`PDF exceeds ${PDF_MAX_BYTES / (1024 * 1024)} MB limit`);
  }
  if (bytes.length < 5 || bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new ToolError("YARBA returned invalid PDF bytes (missing %PDF- header)");
  }
  return bytes;
}

/**
 * Fetch a compiled resume PDF via `get_resume_pdf(include_base64: true)`, verify `%PDF-` bytes
 * (<= 25 MB), and write atomically to a scoped local path without returning base64 over MCP.
 */
export async function saveResumePdf(
  resumeId: string,
  outPath: string,
  params: SaveResumePdfParams = {},
  options: CallYarbaOptions = {},
): Promise<SaveResumePdfResult> {
  const id = requireResumeId(resumeId);
  const target = checkPath(outPath, params.allowedRoots, "yarba");
  const env = options.env ?? process.env;
  if (isWithinRoot(target, opsHome()) || isWithinRoot(target, resolveOpsHome(env))) {
    throw new ToolError("path must not be under the ops home directory");
  }

  const raw = await callYarbaMcpTool<unknown>(
    "get_resume_pdf",
    {
      resume_id: id,
      force: params.force ?? false,
      include_base64: true,
    },
    {
      ...options,
      timeoutMs: options.timeoutMs ?? WRITE_TIMEOUT_MS,
    },
  );
  if (!isRecord(raw)) {
    throw new ToolError("YARBA get_resume_pdf response was not an object");
  }

  const bytes = decodeValidatedPdf(raw.pdf_base64);
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const realParent = realpathSync(parent);
  if (isWithinRoot(realParent, opsHome()) || isWithinRoot(realParent, resolveOpsHome(env))) {
    throw new ToolError("path must not be under the ops home directory");
  }
  if (params.allowedRoots?.length) {
    checkPath(join(realParent, basename(target)), params.allowedRoots, "yarba");
  }

  const tmpPath = join(
    parent,
    `.${basename(target)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(tmpPath, bytes);
    renameSync(tmpPath, target);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temporary file cleanup error.
    }
    throw err;
  }

  return {
    resumeId: optionalString(raw.resume_id, 80) ?? id,
    path: target,
    filename: optionalString(raw.filename, 255) ?? basename(target),
    sizeBytes: bytes.length,
    pdfUrl: optionalString(raw.pdf_url, 2048),
  };
}
