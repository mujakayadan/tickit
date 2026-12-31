import { execFile } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { TextDecoder } from "node:util";
import {
  type BwSecretItem,
  extractBitwardenSecretField,
  fetchBitwardenItemInMemory,
  maskSecretsInText,
  type ParsedBitwardenField,
  parseBitwardenFieldSelector,
  resolveBitwardenSessionToken,
  validateBitwardenItemId,
} from "./lib/core/blind-secrets.ts";
import { resolveBinary, tryParseJson } from "./lib/core/cli.ts";
import { checkPath } from "./lib/core/paths.ts";
import { redact } from "./lib/core/redact.ts";
import {
  bool,
  dict,
  int,
  list,
  notFlag,
  obj,
  oneOf,
  PATTERNS,
  pick,
  str,
  ToolError,
  tool,
} from "./lib/core/schema-helpers.ts";
import type { Cli, JsonObject, Provider, ProviderConfig, ShellRule } from "./lib/core/types.ts";

const repo = str("Repository as OWNER/NAME.", { pattern: PATTERNS.githubRepo });
const number = int("Pull request or issue number.", { minimum: 1 });
const limit = (def = 20, max = 100) =>
  int("Maximum results.", { minimum: 1, maximum: max, default: def });
const body = str("Markdown body.", { minLength: 1, maxLength: 20000 });

function checkOwner(owner: string, pcfg: ProviderConfig): string | undefined {
  const owners = pcfg.scope.owners ?? [];
  if (!owners.length) return undefined;
  return owners.map((o) => o.toLowerCase()).includes(owner.toLowerCase())
    ? undefined
    : `owner "${owner}" is not in providers.github.scope.owners`;
}

function ownerScope(
  args: { repo?: string; owner?: string },
  pcfg: ProviderConfig,
): string | undefined {
  return (
    (args.repo ? checkOwner(args.repo.split("/")[0] ?? "", pcfg) : undefined) ??
    (args.owner ? checkOwner(args.owner, pcfg) : undefined)
  );
}

const SECRET_API_PATHS =
  /\/(actions|dependabot|codespaces)\/secrets\/[^/]+$|\/keys?$|\/installation\/token/i;

const OWNER_PATTERN = "^[A-Za-z0-9-]{1,39}$";
const owner = str("User or organization login.", { pattern: OWNER_PATTERN });
const visibility = oneOf(
  ["public", "private"],
  "Repository visibility. Ask the user; there is no default.",
);

/** Long-lived environment branches; everything else is `<user>/<type>/<name>`. */
export const ENV_BRANCHES = ["main", "dev", "qa", "staging"] as const;
const OPTIONAL_ENVS = ["qa", "staging"] as const;
/** Heads `main` accepts: promotions from env branches and Dependabot. */
const MAIN_SOURCES = /^(?:dev|qa|staging|dependabot\/.+)$/;
const isEnvBranch = (b: string): boolean => (ENV_BRANCHES as readonly string[]).includes(b);
const POSITIVE_NUMERIC_ID = "^[1-9][0-9]{0,19}$";
const WORKFLOW_PATTERN = "^[A-Za-z0-9._-]+$";
const WORKFLOW_INPUT_KEY_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
const MAX_WORKFLOW_INPUTS = 25;
const MAX_WORKFLOW_INPUT_VALUE_CHARS = 2000;
const REPO_LIST_FIELDS =
  "nameWithOwner,isPrivate,isArchived,description,primaryLanguage,defaultBranchRef,updatedAt,url";
const branchRef = (desc = "Branch name.") =>
  str(desc, { pattern: "^[^\\s~^:?*\\[\\\\]+$", minLength: 1, maxLength: 255 });

/** Rejects malformed or traversal-like branch names and returns the validated name. */
export function assertValidBranchName(branch: string): string {
  if (!branch || /^\/|\/$|\.\.|\/\/|\s/.test(branch) || branch.toLowerCase().startsWith("refs/")) {
    throw new ToolError(`Invalid branch name "${branch}".`);
  }
  return branch;
}

function encodeBranchPath(branch: string): string {
  return assertValidBranchName(branch)
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

const TOPIC_PATTERN = "^[a-z0-9][a-z0-9-]{0,49}$";
const TOPIC_RE = new RegExp(TOPIC_PATTERN);
const MAX_REPO_TOPICS = 20;

/** Builds a GitHub repository metadata PATCH payload from optional description and homepage fields. */
export function buildRepoMetadataPatch(input: {
  description?: string | undefined;
  homepage?: string | undefined;
}): Record<string, string> {
  const patch: Record<string, string> = {};
  if (input.description !== undefined) {
    if (input.description.length > 350) {
      throw new ToolError("Repository description must be at most 350 characters.");
    }
    patch.description = input.description;
  }
  if (input.homepage !== undefined) {
    if (input.homepage === "") {
      patch.homepage = "";
    } else {
      let url: URL;
      try {
        url = new URL(input.homepage);
      } catch {
        throw new ToolError(`Invalid homepage URL "${input.homepage}".`);
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new ToolError("Homepage URL must use http:// or https://.");
      }
      patch.homepage = url.toString();
    }
  }
  return patch;
}

function assertValidTopic(topic: string): string {
  if (!TOPIC_RE.test(topic)) {
    throw new ToolError(
      `Invalid GitHub topic "${topic}": use lowercase letters, digits, and hyphens (1-50 chars).`,
    );
  }
  return topic;
}

/** Resolves the target topic list for replace (`topics`) or incremental (`addTopics`/`removeTopics`) updates. */
export function resolveRepoTopics(
  input: {
    topics?: string[] | undefined;
    addTopics?: string[] | undefined;
    removeTopics?: string[] | undefined;
  },
  current: readonly string[] = [],
): string[] {
  if (
    input.topics !== undefined &&
    (input.addTopics !== undefined || input.removeTopics !== undefined)
  ) {
    throw new ToolError(
      "Pass either 'topics' to replace all topics or 'addTopics'/'removeTopics' to modify existing ones, not both.",
    );
  }
  let next: string[];
  if (input.topics !== undefined) {
    next = [...new Set(input.topics.map(assertValidTopic))];
  } else {
    const removeSet = new Set((input.removeTopics ?? []).map(assertValidTopic));
    const kept = current.filter((t) => !removeSet.has(t));
    const added = (input.addTopics ?? []).map(assertValidTopic);
    next = [...new Set([...kept, ...added])];
  }
  if (next.length > MAX_REPO_TOPICS) {
    throw new ToolError(`GitHub allows at most ${MAX_REPO_TOPICS} topics per repository.`);
  }
  return next;
}

/** Builds a GitHub pull-request PATCH payload from optional edit fields. */
export function buildPrPatch(input: {
  base?: string | undefined;
  title?: string | undefined;
  body?: string | undefined;
}): Record<string, string> {
  const patch: Record<string, string> = {};
  if (input.base !== undefined) patch.base = assertValidBranchName(input.base);
  if (input.title !== undefined) patch.title = input.title;
  if (input.body !== undefined) patch.body = input.body;
  return patch;
}

/**
 * Ensures a remote branch is safe to delete: never an environment branch, never the repository's
 * current default branch, and must have zero commits ahead of the default branch.
 */
export function assertBranchDeletable(
  branch: string,
  defaultBranch: string,
  aheadBy: number,
): void {
  const name = assertValidBranchName(branch);
  const lower = name.toLowerCase();
  if (ENV_BRANCHES.some((env) => env.toLowerCase() === lower)) {
    throw new ToolError(`Refusing to delete protected environment branch "${name}".`);
  }
  if (defaultBranch.toLowerCase() === lower) {
    throw new ToolError(
      `Refusing to delete "${name}" because it is the repository's current default branch.`,
    );
  }
  if (aheadBy > 0) {
    throw new ToolError(
      `Refusing to delete "${name}": it has ${aheadBy} commit(s) not yet in "${defaultBranch}". Merge or retarget it first.`,
    );
  }
}

export type MergeMethod = "squash" | "merge";

export interface MergeMethodOptions {
  hasPromotionBranches?: boolean | undefined;
}

async function branchExists(cli: Cli, repoSlug: string, branch: string): Promise<boolean> {
  try {
    await cli(["api", `repos/${repoSlug}/branches/${branch}`], { parse: "json" });
    return true;
  } catch (err) {
    if (/\b404\b|not found|branch not found/i.test(errorMessage(err))) return false;
    throw err;
  }
}

/**
 * Checks whether a repository has any GitOps promotion branch (`dev`, `qa`, or `staging`).
 * Ignores HTTP 404 responses for missing branches and rethrows unexpected API errors.
 */
export async function hasPromotionBranches(cli: Cli, repoSlug: string): Promise<boolean> {
  if (await branchExists(cli, repoSlug, "dev")) return true;
  const [hasQa, hasStaging] = await Promise.all([
    branchExists(cli, repoSlug, "qa"),
    branchExists(cli, repoSlug, "staging"),
  ]);
  return hasQa || hasStaging;
}

/**
 * GitOps merge rules: features squash into `dev`; promotions into `main` use merge commits so
 * branches never diverge; `main` only accepts promotions and Dependabot when the repo has a
 * `dev`, `qa`, or `staging` branch. Single-branch repositories without promotion branches allow
 * squash-merging feature PRs directly into `main`.
 */
export function mergeMethodFor(
  base: string,
  head: string,
  requested: MergeMethod | "auto",
  options: MergeMethodOptions = {},
): MergeMethod {
  const hasPromotions = options.hasPromotionBranches ?? true;
  if (base === "main" && !MAIN_SOURCES.test(head)) {
    if (hasPromotions) {
      throw new ToolError(
        `main only accepts pull requests from dev, qa, staging or dependabot/*; "${head}" must target dev.`,
      );
    }
    return requested === "auto" ? "squash" : requested;
  }
  const needsMerge = (base === "main" && hasPromotions) || isEnvBranch(head);
  if (needsMerge && requested === "squash") {
    throw new ToolError(
      `${head} → ${base} must use a merge commit; squashing would make the branches diverge.`,
    );
  }
  if (needsMerge) return "merge";
  return requested === "auto" ? "squash" : requested;
}

export interface RawRepoListItem {
  nameWithOwner?: string | undefined;
  isPrivate?: boolean | undefined;
  isArchived?: boolean | undefined;
  description?: string | null | undefined;
  primaryLanguage?: { name?: string | null | undefined } | null | undefined;
  defaultBranchRef?: { name?: string | null | undefined } | null | undefined;
  updatedAt?: string | undefined;
  url?: string | undefined;
}

export interface CompactRepoItem {
  nameWithOwner: string;
  isPrivate: boolean;
  isArchived: boolean;
  description?: string;
  primaryLanguage?: string;
  defaultBranch?: string;
  updatedAt: string;
  url: string;
}

/** Filters repositories by optional case-insensitive substring on name/description and compacts fields. */
export function filterAndFormatRepos(
  items: readonly RawRepoListItem[],
  query?: string,
  maxItems = 50,
): CompactRepoItem[] {
  const needle = query?.trim().toLowerCase();
  const matched = needle
    ? items.filter((item) => {
        const name = (item.nameWithOwner ?? "").toLowerCase();
        const desc = (item.description ?? "").toLowerCase();
        return name.includes(needle) || desc.includes(needle);
      })
    : items;
  return matched.slice(0, maxItems).map((item) => {
    const description = item.description?.trim();
    const primaryLanguage = item.primaryLanguage?.name?.trim();
    const defaultBranch = item.defaultBranchRef?.name?.trim();
    return {
      nameWithOwner: item.nameWithOwner ?? "",
      isPrivate: Boolean(item.isPrivate),
      isArchived: Boolean(item.isArchived),
      ...(description ? { description: description.slice(0, 140) } : {}),
      ...(primaryLanguage ? { primaryLanguage } : {}),
      ...(defaultBranch ? { defaultBranch } : {}),
      updatedAt: item.updatedAt ?? "",
      url: item.url ?? "",
    };
  });
}

/** Validates workflow dispatch parameters and builds argument-array flags for `gh workflow run`. */
export function buildWorkflowDispatchArgs(input: {
  repo: string;
  workflow: string;
  ref?: string | undefined;
  inputs?: Record<string, string> | undefined;
}): { args: string[]; inputKeys: string[] } {
  const workflow = notFlag(input.workflow, "workflow");
  if (workflow.includes("..")) {
    throw new ToolError('Workflow identifier must not contain "..".');
  }
  const args = ["workflow", "run", workflow, "--repo", notFlag(input.repo, "repo")];
  if (input.ref !== undefined) {
    const ref = notFlag(assertValidBranchName(input.ref), "ref");
    args.push("--ref", ref);
  }
  const entries = Object.entries(input.inputs ?? {});
  if (entries.length > MAX_WORKFLOW_INPUTS) {
    throw new ToolError(`Workflow dispatch supports at most ${MAX_WORKFLOW_INPUTS} inputs.`);
  }
  const inputKeys: string[] = [];
  for (const [key, value] of entries) {
    if (!WORKFLOW_INPUT_KEY_RE.test(key)) {
      throw new ToolError(
        `Invalid workflow input key "${key}": use letters, digits, underscores, dots, or hyphens (1-64 chars, not starting with "-").`,
      );
    }
    if (value.length > MAX_WORKFLOW_INPUT_VALUE_CHARS) {
      throw new ToolError(
        `Workflow input "${key}" exceeds ${MAX_WORKFLOW_INPUT_VALUE_CHARS} characters.`,
      );
    }
    args.push("-f", `${key}=${value}`);
    inputKeys.push(key);
  }
  return { args, inputKeys };
}

/** Builds the exact typed confirmation string for `github_repo_archive`. */
export function repoArchiveConfirmFor(repoSlug: string, archived: boolean): string {
  return `${archived ? "archive" : "unarchive"} ${repoSlug}`;
}

const REPO_NAME_PATTERN = "^[A-Za-z0-9_.-]{1,100}$";
const REPO_NAME_RE = new RegExp(REPO_NAME_PATTERN);

/** Validates a repository name slug (not a full owner/name path) for rename or fork. */
export function assertValidRepoSlugName(value: string, field = "name"): string {
  if (!REPO_NAME_RE.test(value) || value === "." || value === ".." || /\.git$/i.test(value)) {
    throw new ToolError(
      `Invalid ${field} "${value}": must match ${REPO_NAME_PATTERN} and must not be ".", "..", or end with ".git".`,
    );
  }
  return value;
}

/** Builds the exact typed confirmation string for `github_repo_rename`. */
export function repoRenameConfirmFor(repoSlug: string, newName: string): string {
  return `rename:${repoSlug}->${newName}`;
}

const GITHUB_SECRET_NAME_PATTERN = "^[A-Z][A-Z0-9_]{0,127}$";
const GITHUB_SECRET_NAME_RE = new RegExp(GITHUB_SECRET_NAME_PATTERN);
const BITWARDEN_FIELD_PATTERN = "^(?:password|username|notes|custom:.+)$";

/** Builds the exact typed confirmation string for `github_secret_set_from_bitwarden`. */
export function repoSecretConfirmFor(repoSlug: string, secretName: string): string {
  return `secret:${repoSlug}:${secretName}`;
}

const API_GET_QUERY_HINT =
  "Do not include a query string ('?') in path; pass query parameters in the separate `query` object (e.g. query: { recursive: \"1\" }).";
const API_GET_ALLOWED_PATH_RE = /^(?:[A-Za-z0-9_.\-/]|%[0-9A-Fa-f]{2}){1,300}$/;
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasSingleLineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0 || code === 0x0a || code === 0x0d) return true;
  }
  return false;
}

function decodePercentOnce(input: string): string {
  return input.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    const bytes = new Uint8Array(run.length / 3);
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = Number.parseInt(run.slice(i * 3 + 1, i * 3 + 3), 16);
      if (byte <= 0x1f || byte === 0x7f) {
        throw new ToolError("path must not contain control characters.");
      }
      bytes[i] = byte;
    }
    try {
      return UTF8_FATAL_DECODER.decode(bytes);
    } catch {
      throw new ToolError("Invalid UTF-8 percent-encoding in path.");
    }
  });
}

function assertNoApiPathHazards(layer: string): void {
  if (layer.includes("?")) {
    throw new ToolError(API_GET_QUERY_HINT);
  }
  if (hasControlChars(layer)) {
    throw new ToolError("path must not contain control characters.");
  }
  if (layer.includes("\\")) {
    throw new ToolError("path must not contain backslashes.");
  }
  if (layer.includes("#")) {
    throw new ToolError("path must not contain URL fragments ('#').");
  }
  if (layer.includes("..")) {
    throw new ToolError("path must not contain '..'");
  }
  if (layer.split("/").includes(".")) {
    throw new ToolError("path must not contain '.' traversal segments.");
  }
}

/**
 * Validates a `github_api_get` REST path, preserving valid percent-encoded characters (such as
 * `%2F` inside branch names) while rejecting embedded query strings, traversal (`..` / `%2e%2e` /
 * double-encoded), backslashes, control bytes, and credential-bearing endpoints.
 */
export function validateApiGetPath(rawPath: string): {
  cleanPath: string;
  decodedPath: string;
} {
  assertNoApiPathHazards(rawPath);
  if (rawPath.startsWith("//")) {
    throw new ToolError("path must be a relative GitHub REST endpoint, not a URL.");
  }
  if (/%(?![0-9A-Fa-f]{2})/.test(rawPath)) {
    throw new ToolError(
      "Invalid percent-encoding in path; every '%' must be followed by two hex digits (e.g. '%2F').",
    );
  }
  const cleanPath = rawPath.startsWith("/") ? rawPath.slice(1) : rawPath;
  if (!cleanPath) {
    throw new ToolError(
      "Invalid GitHub REST path format; use letters, digits, '_', '.', '-', '/', and '%XX' escapes.",
    );
  }
  notFlag(cleanPath, "path");
  if (SECRET_API_PATHS.test(rawPath) || SECRET_API_PATHS.test(`/${cleanPath}`)) {
    throw new ToolError("This endpoint can expose credential material and is blocked by policy.");
  }

  let current = cleanPath;
  let rounds = 0;
  while (/%[0-9A-Fa-f]{2}/.test(current)) {
    rounds += 1;
    if (rounds > 4) {
      throw new ToolError("path must not contain multi-layer percent-encoding.");
    }
    current = decodePercentOnce(current);
    assertNoApiPathHazards(current);
    if (current.startsWith("/")) {
      throw new ToolError("path must be a relative GitHub REST endpoint.");
    }
    notFlag(current, "path");
    if (SECRET_API_PATHS.test(current) || SECRET_API_PATHS.test(`/${current}`)) {
      throw new ToolError("This endpoint can expose credential material and is blocked by policy.");
    }
  }
  if (rounds > 1) {
    throw new ToolError("path must not contain double-encoded percent sequences.");
  }
  if (!API_GET_ALLOWED_PATH_RE.test(cleanPath)) {
    throw new ToolError(
      "Invalid GitHub REST path format; use letters, digits, '_', '.', '-', '/', and '%XX' escapes.",
    );
  }
  return { cleanPath, decodedPath: current };
}

export { type BwSecretItem, type ParsedBitwardenField, parseBitwardenFieldSelector };

export interface SecretProvisionOptions {
  env?: NodeJS.ProcessEnv | undefined;
  fetchItem?: ((itemId: string, session: string) => Promise<BwSecretItem>) | undefined;
}

/**
 * Blindly provisions a GitHub repository secret from an unlocked Bitwarden vault item without
 * exposing secret material or secret length in return values, logs, temp files, or error messages.
 */
export async function provisionSecretFromBitwarden(
  input: {
    repo: string;
    secretName: string;
    bitwardenItemId: string;
    bitwardenField: string;
    app: "actions" | "dependabot";
    confirm: string;
  },
  cli: Cli,
  options: SecretProvisionOptions = {},
): Promise<{
  repo: string;
  secretName: string;
  app: "actions" | "dependabot";
  sourceItemId: string;
  sourceField: string;
  updated: true;
}> {
  if (!GITHUB_SECRET_NAME_RE.test(input.secretName)) {
    throw new ToolError(
      `Invalid secretName "${input.secretName}": must match ${GITHUB_SECRET_NAME_PATTERN}.`,
    );
  }
  if (/^GITHUB_/i.test(input.secretName)) {
    throw new ToolError(
      `Invalid secretName "${input.secretName}": GitHub reserves the GITHUB_ prefix for built-in secrets.`,
    );
  }
  const itemId = validateBitwardenItemId(input.bitwardenItemId);
  const parsedField = parseBitwardenFieldSelector(input.bitwardenField);
  const expectedConfirm = repoSecretConfirmFor(input.repo, input.secretName);
  if (input.confirm !== expectedConfirm) {
    throw new ToolError(
      `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after the user explicitly approves setting secret "${input.secretName}" on "${input.repo}".`,
    );
  }

  const env = options.env ?? process.env;
  const session = resolveBitwardenSessionToken(env);
  const item = options.fetchItem
    ? await options.fetchItem(itemId, session)
    : await fetchBitwardenItemInMemory(itemId, session, env);
  const secretValue = extractBitwardenSecretField(item, itemId, parsedField);

  try {
    await cli(["secret", "set", input.secretName, "--repo", input.repo, "--app", input.app], {
      input: secretValue,
      parse: "text",
    });
  } catch (err) {
    throw new ToolError(maskSecretsInText(errorMessage(err), [secretValue]));
  }

  return {
    repo: input.repo,
    secretName: input.secretName,
    app: input.app,
    sourceItemId: itemId,
    sourceField: parsedField.label,
    updated: true,
  };
}

interface CheckRun {
  name: string;
  bucket: string;
  state?: string | undefined;
}

/** Refuses to merge unless every check passed: the free-plan substitute for required checks. */
export function assertChecksGreen(checks: CheckRun[]): void {
  if (!checks.length) {
    throw new ToolError(
      "No CI checks reported on this pull request. The GitOps standard needs pr-policy and CI to pass before merging.",
    );
  }
  const notGreen = checks.filter((c) => c.bucket !== "pass" && c.bucket !== "skipping");
  if (notGreen.length) {
    throw new ToolError(
      `Checks are not green: ${notGreen.map((c) => `${c.name} (${c.bucket})`).join(", ")}.`,
    );
  }
}

export interface StatusRollupNode {
  __typename?: string | undefined;
  name?: string | undefined;
  context?: string | undefined;
  status?: string | undefined;
  state?: string | undefined;
  conclusion?: string | null | undefined;
}

/** Extract pending, failing, and passing check names from a `statusCheckRollup` array. */
export function classifyStatusRollup(rollup: unknown): {
  passing: string[];
  pending: string[];
  failing: string[];
} {
  const passing = new Set<string>();
  const pending = new Set<string>();
  const failing = new Set<string>();
  if (!Array.isArray(rollup)) return { passing: [], pending: [], failing: [] };

  for (const raw of rollup) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as StatusRollupNode;
    const label = (item.name ?? item.context ?? "").trim();
    if (!label) continue;

    if (item.__typename === "StatusContext" || (item.context && !item.status)) {
      const st = (item.state ?? "").toUpperCase();
      if (st === "SUCCESS") passing.add(label);
      else if (st === "FAILURE" || st === "ERROR") failing.add(label);
      else pending.add(label);
      continue;
    }

    const status = (item.status ?? "").toUpperCase();
    const conclusion = (item.conclusion ?? "").toUpperCase();
    if (status && status !== "COMPLETED") {
      pending.add(label);
    } else if (conclusion === "SUCCESS" || conclusion === "SKIPPED" || conclusion === "NEUTRAL") {
      passing.add(label);
    } else if (conclusion) {
      failing.add(label);
    } else {
      pending.add(label);
    }
  }

  return {
    passing: [...passing],
    pending: [...pending],
    failing: [...failing],
  };
}

function isBranchPolicyMergeError(err: unknown): boolean {
  return /base branch policy prohibits the merge|is not mergeable|protected branch hook declined|required status check|approving review/i.test(
    errorMessage(err),
  );
}

interface BranchRuleRecord {
  type?: string | undefined;
  parameters?: Record<string, unknown> | undefined;
}

interface ClassicBranchProtection {
  required_status_checks?:
    | {
        strict?: boolean | undefined;
        contexts?: string[] | undefined;
        checks?: Array<{ context?: string | undefined }> | undefined;
      }
    | null
    | undefined;
  required_pull_request_reviews?:
    | {
        required_approving_review_count?: number | undefined;
        require_code_owner_reviews?: boolean | undefined;
      }
    | null
    | undefined;
  required_conversation_resolution?: { enabled?: boolean | undefined } | null | undefined;
}

export interface PendingMergeResult {
  merged: false;
  pending: true;
  repo: string;
  number: number;
  mergeable: string | null;
  mergeStateStatus: string | null;
  reviewDecision: string | null;
  pendingChecks: string[];
  missingRequiredChecks?: string[];
  watchCommand: string;
  message: string;
}

function extractBranchPolicyRequirements(
  rules: unknown,
  protection: ClassicBranchProtection | undefined,
): {
  requiredChecks: string[];
  strictStatusChecks: boolean;
  requiredApprovals: number;
  requiresCodeOwners: boolean;
  requiresThreadResolution: boolean;
} {
  const requiredChecks = new Set<string>();
  let strictStatusChecks = Boolean(protection?.required_status_checks?.strict);
  let requiredApprovals =
    protection?.required_pull_request_reviews?.required_approving_review_count ?? 0;
  let requiresCodeOwners = Boolean(
    protection?.required_pull_request_reviews?.require_code_owner_reviews,
  );
  let requiresThreadResolution = Boolean(protection?.required_conversation_resolution?.enabled);

  for (const ctx of protection?.required_status_checks?.contexts ?? []) {
    if (typeof ctx === "string" && ctx.trim()) requiredChecks.add(ctx.trim());
  }
  for (const chk of protection?.required_status_checks?.checks ?? []) {
    if (typeof chk?.context === "string" && chk.context.trim()) {
      requiredChecks.add(chk.context.trim());
    }
  }

  if (Array.isArray(rules)) {
    for (const raw of rules) {
      if (!raw || typeof raw !== "object") continue;
      const rule = raw as BranchRuleRecord;
      const params = rule.parameters ?? {};
      if (rule.type === "required_status_checks") {
        if (params.strict_required_status_checks_policy === true) {
          strictStatusChecks = true;
        }
        const list = params.required_status_checks;
        if (Array.isArray(list)) {
          for (const entry of list) {
            if (
              entry &&
              typeof entry === "object" &&
              typeof (entry as { context?: unknown }).context === "string"
            ) {
              const c = ((entry as { context: string }).context ?? "").trim();
              if (c) requiredChecks.add(c);
            }
          }
        }
      } else if (rule.type === "pull_request") {
        const count = params.required_approving_review_count;
        if (typeof count === "number" && count > requiredApprovals) {
          requiredApprovals = count;
        }
        if (params.require_code_owner_review === true) requiresCodeOwners = true;
        if (params.required_review_thread_resolution === true) {
          requiresThreadResolution = true;
        }
      }
    }
  }

  return {
    requiredChecks: [...requiredChecks],
    strictStatusChecks,
    requiredApprovals,
    requiresCodeOwners,
    requiresThreadResolution,
  };
}

/**
 * Re-inspect PR merge state, check runs, branch rulesets/protection, and review threads after
 * `gh pr merge` fails with a branch-policy error. Returns a structured pending object with
 * `watchCommand` when ready-for-review checks or mergeability evaluation are still in flight,
 * or throws an enriched `ToolError` naming every unmet branch policy requirement.
 */
export async function inspectBranchPolicyBlock(
  cli: Cli,
  repoSlug: string,
  prNumber: number,
  baseBranch: string,
  fallbackState: {
    reviewDecision?: string | undefined;
    mergeable?: string | undefined;
    mergeStateStatus?: string | undefined;
  },
  originalError: unknown,
): Promise<PendingMergeResult> {
  const n = String(prNumber);
  const encodedBase = encodeBranchPath(baseBranch);
  const [repoOwner, repoName] = splitRepo(repoSlug);

  const threadsQuery = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          reviewThreads(first: 100) {
            nodes { isResolved }
          }
        }
      }
    }
  `;

  const [freshPr, freshRawChecks, rulesRes, protectionRes, threadsRes] = await Promise.all([
    cli<{
      reviewDecision?: string;
      mergeable?: string;
      mergeStateStatus?: string;
      statusCheckRollup?: unknown;
    }>(
      [
        "pr",
        "view",
        n,
        "-R",
        repoSlug,
        "--json",
        "reviewDecision,mergeable,mergeStateStatus,statusCheckRollup",
      ],
      { parse: "json" },
    ).catch(() => undefined),
    cli(["pr", "checks", n, "-R", repoSlug, "--json", "name,state,bucket"], {
      okCodes: [0, 1, 8],
      parse: "text",
    }).catch(() => "[]"),
    cli<unknown>(["api", `repos/${repoSlug}/rules/branches/${encodedBase}`], {
      parse: "json",
    }).catch(() => undefined),
    cli<ClassicBranchProtection>(["api", `repos/${repoSlug}/branches/${encodedBase}/protection`], {
      parse: "json",
    }).catch(() => undefined),
    runGraphql<{
      repository?: {
        pullRequest?: {
          reviewThreads?: { nodes?: Array<{ isResolved?: boolean } | null> };
        } | null;
      } | null;
    }>(cli, threadsQuery, {
      owner: repoOwner,
      name: repoName,
      number: prNumber,
    }).catch(() => undefined),
  ]);

  const mergeable = (freshPr?.mergeable ?? fallbackState.mergeable ?? "").toUpperCase() || null;
  const mergeStateStatus =
    (freshPr?.mergeStateStatus ?? fallbackState.mergeStateStatus ?? "").toUpperCase() || null;
  const reviewDecision =
    (freshPr?.reviewDecision ?? fallbackState.reviewDecision ?? "").toUpperCase() || null;

  const parsedChecks: CheckRun[] =
    typeof freshRawChecks === "string" && freshRawChecks.trim().startsWith("[")
      ? (JSON.parse(freshRawChecks) as CheckRun[])
      : [];
  const rollup = classifyStatusRollup(freshPr?.statusCheckRollup);

  const passingSet = new Set<string>(rollup.passing);
  const pendingSet = new Set<string>(rollup.pending);
  const failingSet = new Set<string>(rollup.failing);

  for (const chk of parsedChecks) {
    const name = chk.name?.trim();
    if (!name) continue;
    if (chk.bucket === "pass" || chk.bucket === "skipping") {
      passingSet.add(name);
      pendingSet.delete(name);
      failingSet.delete(name);
    } else if (chk.bucket === "fail" || chk.bucket === "cancel") {
      failingSet.add(name);
      pendingSet.delete(name);
    } else {
      pendingSet.add(name);
    }
  }

  const policy = extractBranchPolicyRequirements(rulesRes, protectionRes);
  const missingRequiredChecks = policy.requiredChecks.filter(
    (req) => !passingSet.has(req) && !pendingSet.has(req) && !failingSet.has(req),
  );

  const threadNodes = threadsRes?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
  const unresolvedThreads = threadNodes.filter((t) => t && t.isResolved === false).length;
  const pendingChecks = [...pendingSet];
  const failingChecks = [...failingSet];
  const watchCommand = `ops github pr-wait ${repoSlug}#${n}`;

  const hasHardBlock =
    failingChecks.length > 0 ||
    reviewDecision === "REVIEW_REQUIRED" ||
    reviewDecision === "CHANGES_REQUESTED" ||
    mergeStateStatus === "DIRTY" ||
    mergeable === "CONFLICTING" ||
    mergeStateStatus === "BEHIND" ||
    (unresolvedThreads > 0 && policy.requiresThreadResolution);

  if (!hasHardBlock && (pendingChecks.length > 0 || mergeable === "UNKNOWN")) {
    return {
      merged: false,
      pending: true,
      repo: repoSlug,
      number: prNumber,
      mergeable,
      mergeStateStatus,
      reviewDecision,
      pendingChecks,
      ...(missingRequiredChecks.length > 0 ? { missingRequiredChecks } : {}),
      watchCommand,
      message:
        pendingChecks.length > 0
          ? `Checks are still pending on ${repoSlug}#${n} (${pendingChecks.join(", ")}). Run \`${watchCommand}\` and merge once green.`
          : `GitHub is still computing mergeability or queuing ready-for-review checks on ${repoSlug}#${n} (mergeable=UNKNOWN, mergeStateStatus=${mergeStateStatus ?? "UNKNOWN"}). Run \`${watchCommand}\` and retry github_pr_merge.`,
    };
  }

  const reasons: string[] = [];
  if (reviewDecision === "REVIEW_REQUIRED") {
    const countNote =
      policy.requiredApprovals > 0
        ? ` (requires ${policy.requiredApprovals} approving review(s)${policy.requiresCodeOwners ? ", including code owners" : ""})`
        : policy.requiresCodeOwners
          ? " (code owner review required)"
          : "";
    reasons.push(`approving review required${countNote}`);
  } else if (reviewDecision === "CHANGES_REQUESTED") {
    reasons.push("changes requested by reviewer");
  }
  if (failingChecks.length > 0) {
    reasons.push(`failing status checks: ${failingChecks.join(", ")}`);
  }
  if (pendingChecks.length > 0) {
    reasons.push(
      `pending status checks: ${pendingChecks.join(", ")} (wait via \`${watchCommand}\`)`,
    );
  }
  if (missingRequiredChecks.length > 0) {
    reasons.push(
      `missing required status checks for "${baseBranch}": ${missingRequiredChecks.join(", ")}`,
    );
  }
  if (unresolvedThreads > 0) {
    reasons.push(
      `${unresolvedThreads} unresolved review thread(s)${policy.requiresThreadResolution ? " (conversation resolution required)" : ""}`,
    );
  }
  if (mergeStateStatus === "BEHIND") {
    reasons.push(
      `head branch is behind "${baseBranch}"${policy.strictStatusChecks ? " (strict up-to-date status checks required)" : ""}`,
    );
  }
  if (mergeStateStatus === "DIRTY" || mergeable === "CONFLICTING") {
    reasons.push(`pull request has merge conflicts with "${baseBranch}"`);
  }

  const stateSummary = `mergeStateStatus=${mergeStateStatus ?? "UNKNOWN"}, mergeable=${mergeable ?? "UNKNOWN"}, reviewDecision=${reviewDecision ?? "NONE"}`;
  if (reasons.length > 0) {
    throw new ToolError(
      `Pull request ${repoSlug}#${n} cannot be merged into "${baseBranch}" (${stateSummary}): ${reasons.join("; ")}.`,
    );
  }

  throw new ToolError(
    `Pull request ${repoSlug}#${n} is blocked by base branch policy on "${baseBranch}" (${stateSummary}). ${redact(errorMessage(originalError))}`,
  );
}

export interface PromoteCommit {
  sha: string;
  commit?: { message?: string | undefined } | undefined;
}

export type PromotePrAction = "created" | "updated" | "unchanged";

export interface PromotePrResult {
  number: number;
  url: string;
  action: PromotePrAction;
}

const MAX_PROMOTE_COMMITS = 30;
const PROMOTE_PR_TITLE = "chore: release";

/** Formats a clean Markdown summary of `main...dev` commits for the `dev -> main` promote PR. */
export function formatPromoteBody(commits: readonly PromoteCommit[]): string {
  const shown = commits.slice(0, MAX_PROMOTE_COMMITS).map((c) => {
    const firstLine = (c.commit?.message ?? "").split(/\r?\n/, 1)[0]?.trim() || "(no message)";
    const shortSha = c.sha.slice(0, 7);
    return `- ${firstLine} (${shortSha})`;
  });
  const overflow = commits.length - shown.length;
  if (overflow > 0) {
    shown.push(`- … and ${overflow} more commit${overflow === 1 ? "" : "s"}`);
  }
  return ["## Changes (`dev` → `main`)", "", ...shown].join("\n");
}

function parseCreatedPr(output: string): { number: number; url: string } {
  const urlMatch = /https?:\/\/\S+\/pull\/(\d+)/.exec(output);
  if (urlMatch?.[0] && urlMatch[1]) {
    return { number: Number(urlMatch[1]), url: urlMatch[0] };
  }
  return { number: 0, url: output.trim() };
}

function isPrAlreadyExistsError(err: unknown): boolean {
  return /a pull request(?:\s+for branch\b[\s\S]*)?\s+already exists/i.test(errorMessage(err));
}

interface RestOpenPullRequest {
  number?: number | undefined;
  html_url?: string | undefined;
  url?: string | undefined;
  body?: string | null | undefined;
  draft?: boolean | undefined;
}

async function queryOpenPrByHeadBase(
  cli: Cli,
  repoSlug: string,
  head: string,
  base: string,
): Promise<{ number: number; url: string; body: string; draft: boolean } | undefined> {
  const repoOwner = repoSlug.split("/")[0] ?? "";
  const headFilter = head.includes(":")
    ? head
    : `${encodeURIComponent(repoOwner)}:${encodeBranchPath(head)}`;
  const baseFilter = encodeBranchPath(base);
  const items = await cli<RestOpenPullRequest[]>(
    ["api", `repos/${repoSlug}/pulls?state=open&head=${headFilter}&base=${baseFilter}`],
    { parse: "json" },
  );
  const first = Array.isArray(items) ? items[0] : undefined;
  if (!first || typeof first.number !== "number") return undefined;
  const url =
    first.html_url || first.url || `https://github.com/${repoSlug}/pull/${String(first.number)}`;
  return {
    number: first.number,
    url,
    body: first.body ?? "",
    draft: Boolean(first.draft),
  };
}

/**
 * Ensures an open `chore: release` (`dev -> main`) promote PR exists and reflects `main...dev`
 * commits. Returns `undefined` when `dev` is not ahead of `main` or `main` does not exist.
 */
export async function ensurePromotePr(
  cli: Cli,
  repo: string,
): Promise<PromotePrResult | undefined> {
  interface CompareResponse {
    ahead_by?: number | undefined;
    commits?: PromoteCommit[] | undefined;
  }
  let compare: CompareResponse;
  try {
    compare = await cli<CompareResponse>(["api", `repos/${repo}/compare/main...dev`], {
      parse: "json",
    });
  } catch (err) {
    if (/\b404\b|not found/i.test(errorMessage(err))) return undefined;
    throw err;
  }
  if ((compare.ahead_by ?? 0) <= 0 || !compare.commits?.length) {
    return undefined;
  }

  const body = formatPromoteBody(compare.commits);
  interface OpenPr {
    number: number;
    url: string;
    body?: string | null | undefined;
  }
  const openPrs = await cli<OpenPr[]>(
    [
      "pr",
      "list",
      "-R",
      repo,
      "--head",
      "dev",
      "--base",
      "main",
      "--state",
      "open",
      "--json",
      "number,url,body",
    ],
    { parse: "json" },
  );
  let existing = Array.isArray(openPrs) ? openPrs[0] : undefined;
  if (!existing) {
    try {
      const created = await cli(
        [
          "pr",
          "create",
          "-R",
          repo,
          "--base",
          "main",
          "--head",
          "dev",
          "--title",
          PROMOTE_PR_TITLE,
          "--body",
          body,
        ],
        { parse: "text" },
      );
      const parsed = parseCreatedPr(created);
      return { number: parsed.number, url: parsed.url, action: "created" };
    } catch (err) {
      if (!isPrAlreadyExistsError(err)) throw err;
      const recovered = await queryOpenPrByHeadBase(cli, repo, "dev", "main").catch(
        () => undefined,
      );
      if (recovered) {
        existing = recovered;
      } else {
        const parsedFromErr = parseCreatedPr(errorMessage(err));
        if (parsedFromErr.number > 0) {
          await cli(["pr", "edit", String(parsedFromErr.number), "-R", repo, "--body", body], {
            parse: "text",
          });
          return { number: parsedFromErr.number, url: parsedFromErr.url, action: "updated" };
        }
        throw err;
      }
    }
  }

  const existingBody = (existing.body ?? "").replace(/\r\n/g, "\n");
  if (body === existingBody) {
    return { number: existing.number, url: existing.url, action: "unchanged" };
  }
  await cli(["pr", "edit", String(existing.number), "-R", repo, "--body", body], {
    parse: "text",
  });
  return { number: existing.number, url: existing.url, action: "updated" };
}

export const GITOPS_LABELS: Record<string, [color: string, description: string]> = {
  bug: ["d73a4a", "Something is not working"],
  enhancement: ["a2eeef", "New feature or request"],
  documentation: ["0075ca", "Documentation only"],
  chore: ["cfd3d7", "Maintenance, tooling, CI"],
  dependencies: ["0366d6", "Dependency updates"],
  security: ["b60205", "Security fix or hardening"],
  "breaking-change": ["e11d21", "Requires a major version bump"],
};

/** Branch ruleset: no deletion or force push, PR-only, conversations resolved, checks required. */
export function rulesetFor(branch: string, requiredChecks: string[]): JsonObject {
  return {
    name: `gitops: ${branch}`,
    target: "branch",
    enforcement: "active",
    bypass_actors: [],
    conditions: { ref_name: { include: [`refs/heads/${branch}`], exclude: [] } },
    rules: [
      { type: "deletion" },
      { type: "non_fast_forward" },
      {
        type: "pull_request",
        parameters: {
          required_approving_review_count: 0,
          dismiss_stale_reviews_on_push: false,
          require_code_owner_review: false,
          require_last_push_approval: false,
          required_review_thread_resolution: true,
          allowed_merge_methods: branch === "dev" ? ["squash", "merge"] : ["merge"],
        },
      },
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: requiredChecks.map((context) => ({ context })),
        },
      },
    ],
  };
}

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const PLAN_KEY = "^[A-Z]{1,4}-\\d{1,4}$";
const LABEL = "^[A-Za-z0-9][A-Za-z0-9 ._:/-]{0,49}$";
const KEY_TOKEN = /\{\{([A-Z]{1,4}-\d{1,4})\}\}/g;

interface PlanImport {
  repo: string;
  issues: { key: string; title: string; body: string; labels?: string[]; milestone?: string }[];
  milestones?: { title: string; dueOn?: string; description?: string }[];
  project?: { owner: string; number: number };
}

interface IssueRef {
  key: string;
  number: number;
  url: string;
}

/** The plan key an issue title starts with (`T-012 Build the order API`). */
export const planKeyOf = (title: string): string | undefined =>
  /^([A-Z]{1,4}-\d{1,4})\s/.exec(title)?.[1];

/** Replace `{{KEY}}` tokens with issue references for the keys that have an issue. */
export function resolveKeys(
  body: string,
  refs: Map<string, IssueRef>,
): { text: string; unresolved: string[] } {
  const unresolved: string[] = [];
  const text = body.replace(KEY_TOKEN, (token, key: string) => {
    const ref = refs.get(key);
    if (ref) return `#${ref.number}`;
    unresolved.push(key);
    return token;
  });
  return { text, unresolved };
}

/**
 * The body of an existing issue updated for keys created in this run: its leftover `{{KEY}}`
 * tokens resolved, and each plan-body line that references a new key appended when the issue
 * doesn't mention that issue yet. Undefined when nothing changes.
 */
export function updatedBody(
  current: string,
  planBody: string,
  refs: Map<string, IssueRef>,
  createdKeys: Set<string>,
): string | undefined {
  const { text } = resolveKeys(current, refs);
  const mentions = (n: number) => new RegExp(`#${n}(?!\\d)`).test(text);
  const additions = planBody
    .split(/\r?\n/)
    .filter((line) =>
      [...line.matchAll(KEY_TOKEN)].some(([, key = ""]) => {
        const ref = createdKeys.has(key) ? refs.get(key) : undefined;
        return ref !== undefined && !mentions(ref.number);
      }),
    )
    .map((line) => resolveKeys(line, refs).text);
  const next = additions.length ? `${text.trimEnd()}\n${additions.join("\n")}` : text;
  return next === current ? undefined : next;
}

const lines = (text: string): string[] => text.split(/\r?\n/).filter((l) => l.trim());

/**
 * Every imported issue carries this label, and only labelled issues count as existing plan issues:
 * applying a label needs triage access, so an outsider can't claim a key with an issue title.
 */
const PLAN_LABEL = "plan";

function repoApi(repo: string, cli: Cli) {
  return {
    post: <T>(path: string, payload: JsonObject, method = "POST") =>
      cli<T>(["api", "-X", method, `repos/${repo}/${path}`, "--input", "-"], {
        input: JSON.stringify(payload),
        parse: "json",
      }),
    text: (path: string, jq: string) =>
      cli(["api", `repos/${repo}/${path}`, "--jq", jq], { parse: "text" }).then((out) =>
        out.replace(/\r?\n$/, ""),
      ),
    lines: (path: string, jq: string) =>
      cli(["api", `repos/${repo}/${path}`, "--paginate", "--jq", jq], { parse: "text" }).then(
        lines,
      ),
  };
}
type RepoApi = ReturnType<typeof repoApi>;

async function existingPlanIssues(api: RepoApi): Promise<Map<string, IssueRef>> {
  const refs = new Map<string, IssueRef>();
  const jq = ".[] | select(.pull_request == null) | {number, title, url: .html_url} | @json";
  for (const line of await api.lines(`issues?state=all&labels=${PLAN_LABEL}&per_page=100`, jq)) {
    const issue = JSON.parse(line) as { number: number; title: string; url: string };
    const key = planKeyOf(issue.title);
    if (key && !refs.has(key)) refs.set(key, { key, number: issue.number, url: issue.url });
  }
  return refs;
}

async function ensureLabels(api: RepoApi, wanted: Iterable<string>): Promise<void> {
  const labels = new Set(
    (await api.lines("labels?per_page=100", ".[].name")).map((l) => l.toLowerCase()),
  );
  for (const label of wanted) {
    if (labels.has(label.toLowerCase())) continue;
    await api.post("labels", { name: label });
    labels.add(label.toLowerCase());
  }
}

/** Resolves milestone titles to numbers, creating the missing ones from the declared list. */
async function milestoneResolver(
  api: RepoApi,
  declaredList: NonNullable<PlanImport["milestones"]>,
): Promise<(title: string) => Promise<number>> {
  const milestones = new Map<string, number>();
  for (const line of await api.lines(
    "milestones?state=all&per_page=100",
    ".[] | {number, title} | @json",
  )) {
    const m = JSON.parse(line) as { number: number; title: string };
    milestones.set(m.title, m.number);
  }
  const declared = new Map(declaredList.map((m) => [m.title, m]));
  return async (title) => {
    const known = milestones.get(title);
    if (known) return known;
    const m = declared.get(title);
    const created = await api.post<{ number: number }>("milestones", {
      title,
      ...(m?.description ? { description: m.description } : {}),
      ...(m?.dueOn ? { due_on: `${m.dueOn}T23:59:59Z` } : {}),
    });
    milestones.set(title, created.number);
    return created.number;
  };
}

async function importIssues(a: PlanImport, cli: Cli) {
  const keys = a.issues.map((i) => i.key);
  const duplicate = keys.find((k, i) => keys.indexOf(k) !== i);
  if (duplicate) throw new ToolError(`key ${duplicate} appears twice`);
  const api = repoApi(a.repo, cli);
  const refs = await existingPlanIssues(api);
  await ensureLabels(api, new Set([PLAN_LABEL, ...a.issues.flatMap((i) => i.labels ?? [])]));
  const milestoneNumber = await milestoneResolver(api, a.milestones ?? []);
  for (const m of a.milestones ?? []) await milestoneNumber(m.title);

  const created: IssueRef[] = [];
  const skipped: IssueRef[] = [];
  const pending: { ref: IssueRef; body: string; text: string }[] = [];
  const existingWithRefs: { ref: IssueRef; body: string }[] = [];
  for (const issue of a.issues) {
    const existing = refs.get(issue.key);
    if (existing) {
      skipped.push(existing);
      if (issue.body.search(KEY_TOKEN) >= 0)
        existingWithRefs.push({ ref: existing, body: issue.body });
      continue;
    }
    const { text, unresolved } = resolveKeys(issue.body, refs);
    const res = await api.post<{ number: number; html_url: string }>("issues", {
      title: `${issue.key} ${issue.title}`,
      body: text,
      labels: [...new Set([PLAN_LABEL, ...(issue.labels ?? [])])],
      ...(issue.milestone ? { milestone: await milestoneNumber(issue.milestone) } : {}),
    });
    const ref = { key: issue.key, number: res.number, url: res.html_url };
    refs.set(issue.key, ref);
    created.push(ref);
    if (unresolved.length) pending.push({ ref, body: issue.body, text });
    if (a.project) {
      await cli(
        [
          "project",
          "item-add",
          String(a.project.number),
          "--owner",
          a.project.owner,
          "--url",
          ref.url,
        ],
        { parse: "text" },
      );
    }
  }

  const unresolved: string[] = [];
  for (const p of pending) {
    const resolved = resolveKeys(p.body, refs);
    unresolved.push(...resolved.unresolved.map((k) => `${p.ref.key} → ${k}`));
    if (resolved.text !== p.text)
      await api.post(`issues/${p.ref.number}`, { body: resolved.text }, "PATCH");
  }

  const createdKeys = new Set(created.map((r) => r.key));
  const updated: IssueRef[] = [];
  for (const e of createdKeys.size ? existingWithRefs : []) {
    const current = await api.text(`issues/${e.ref.number}`, '.body // ""');
    const body = updatedBody(current.replace(/\r?\n$/, ""), e.body, refs, createdKeys);
    if (body === undefined) continue;
    await api.post(`issues/${e.ref.number}`, { body }, "PATCH");
    updated.push(e.ref);
  }
  return {
    created,
    skipped,
    ...(updated.length ? { updated } : {}),
    ...(unresolved.length ? { unresolved } : {}),
    next: "Write each key's issue number into TODO.md (- **Issue:** #n).",
  };
}

const PR_FIELDS =
  "number,title,author,state,isDraft,headRefName,baseRefName,reviewDecision,updatedAt,url";
const RUN_FIELDS =
  "databaseId,displayTitle,workflowName,status,conclusion,headBranch,event,createdAt,url";

const GITHUB_HTTPS_REMOTE =
  /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;
const GITHUB_SSH_REMOTE =
  /^(?:ssh:\/\/)?git@github\.com[:/]([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/i;
const GIT_REPO_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
] as const;

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "never",
  };
  for (const key of GIT_REPO_ENV_VARS) delete env[key];
  return env;
}

/** Extracts `owner/repo` from a GitHub HTTPS or SSH remote URL, or undefined if unrelated. */
export function parseGitHubRemote(url: string): string | undefined {
  const trimmed = url.trim();
  return trimmed.match(GITHUB_HTTPS_REMOTE)?.[1] ?? trimmed.match(GITHUB_SSH_REMOTE)?.[1];
}

function normalizedRealPath(path: string): string {
  const real = realpathSync.native(path);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

function execGit(
  args: string[],
  cwd: string,
  timeout = 60000,
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const { command, prefixArgs } = resolveBinary("git");
  return new Promise((resolvePromise, reject) => {
    execFile(
      command,
      [...prefixArgs, ...args],
      { cwd, env: cleanGitEnv(), timeout, windowsHide: true, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (err) {
          const errInfo = err as { code?: unknown; killed?: boolean; signal?: string | null };
          if (errInfo.killed || errInfo.signal) {
            const note = `(timed out or terminated after ${timeout}ms)`;
            resolvePromise({
              ok: false,
              stdout: stdout ?? "",
              stderr: [stderr ?? "", note].filter(Boolean).join("\n"),
            });
            return;
          }
          if (typeof errInfo.code !== "number") {
            reject(err);
            return;
          }
        }
        resolvePromise({ ok: !err, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

async function runGit(args: string[], cwd: string, timeout = 60000): Promise<string> {
  const res = await execGit(args, cwd, timeout);
  if (!res.ok) {
    const parts = [res.stderr.trim(), res.stdout.trim()].filter(Boolean);
    const raw = redact(parts.join("\n"));
    const detail = raw.length > 4000 ? `...${raw.slice(-4000)}` : raw;
    throw new ToolError(
      `git ${args.join(" ")} failed${detail ? `: ${detail}` : " (non-zero exit with empty output)"}`,
    );
  }
  return res.stdout.trim();
}

async function validateSourceRepo(source: string): Promise<void> {
  if (!isAbsolute(source)) {
    throw new ToolError(`\`source\` must be an absolute path (got "${source}").`);
  }
  let isDir = false;
  try {
    isDir = statSync(source).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) {
    throw new ToolError(`Source directory "${source}" does not exist.`);
  }
  if (!existsSync(join(source, ".git"))) {
    throw new ToolError(`Source "${source}" must be the root directory of a local git repository.`);
  }
  const topLevel = await runGit(["rev-parse", "--show-toplevel"], source).catch(() => null);
  if (!topLevel || normalizedRealPath(topLevel) !== normalizedRealPath(source)) {
    throw new ToolError(`Source "${source}" must be the root directory of a local git repository.`);
  }
  const hasMain = await execGit(["rev-parse", "--verify", "refs/heads/main"], source, 30000);
  if (!hasMain.ok) {
    throw new ToolError(
      `Local repository "${source}" has no \`main\` branch yet. Commit the initial state on \`main\` first.`,
    );
  }
}

async function ensureMatchingOrigin(repoSlug: string, source: string): Promise<void> {
  const remoteRes = await execGit(["remote", "get-url", "origin"], source, 30000);
  if (!remoteRes.ok) {
    await runGit(["remote", "add", "origin", `https://github.com/${repoSlug}.git`], source);
    return;
  }
  const remoteUrl = remoteRes.stdout.trim();
  const parsed = parseGitHubRemote(remoteUrl);
  if (!parsed || parsed.toLowerCase() !== repoSlug.toLowerCase()) {
    throw new ToolError(
      `Remote "origin" in "${source}" points to "${redact(remoteUrl)}" instead of "${repoSlug}".`,
    );
  }
}

/**
 * Validates `source` is a local git repo root with `refs/heads/main` and configures `origin` to
 * match `repoSlug` when absent. Kept separate from pushing so callers fail before network I/O.
 */
export async function prepareSeedSource(repoSlug: string, source: string): Promise<void> {
  await validateSourceRepo(source);
  await ensureMatchingOrigin(repoSlug, source);
}

/** Preserve the failing tail of verbose CI logs within `tailLines` and `maxChars`. */
export function sliceTailLog(raw: string, tailLines = 400, maxChars = 45_000): string {
  const lines = raw.split(/\r?\n/);
  let omittedLines = 0;
  let kept = lines;
  if (lines.length > tailLines) {
    omittedLines = lines.length - tailLines;
    kept = lines.slice(-tailLines);
  }
  let text = kept.join("\n");
  let omittedChars = 0;
  if (text.length > maxChars) {
    omittedChars = text.length - maxChars;
    text = text.slice(-maxChars);
  }
  if (omittedLines === 0 && omittedChars === 0) return text;
  const parts: string[] = [];
  if (omittedLines > 0) parts.push(`${omittedLines} leading lines`);
  if (omittedChars > 0) parts.push(`${omittedChars} leading chars`);
  return `[... omitted ${parts.join(" and ")} — showing tail ...]\n${text}`;
}

interface JobLogBucket {
  name: string;
  lines: string[];
}

function groupFailedLogJobs(raw: string): JobLogBucket[] {
  const lines = raw.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const buckets = new Map<string, string[]>();
  let currentJob: string | undefined;
  let matchedJobLines = 0;

  for (const line of lines) {
    const firstTab = line.indexOf("\t");
    const secondTab = firstTab > 0 ? line.indexOf("\t", firstTab + 1) : -1;
    if (firstTab > 0 && secondTab > firstTab) {
      const jobName = line.slice(0, firstTab).trim();
      if (jobName) {
        currentJob = jobName;
        matchedJobLines += 1;
        const existing = buckets.get(jobName);
        if (existing) existing.push(line);
        else buckets.set(jobName, [line]);
        continue;
      }
    }
    if (currentJob) {
      buckets.get(currentJob)?.push(line);
    }
  }

  if (matchedJobLines === 0 || buckets.size <= 1) return [];
  return [...buckets.entries()].map(([name, jobLines]) => ({ name, lines: jobLines }));
}

function allocateWaterFill(needs: readonly number[], totalBudget: number, floor: number): number[] {
  const allocations = new Array<number>(needs.length).fill(0);
  const indexed = needs.map((need, index) => ({ need, index })).sort((a, b) => a.need - b.need);
  let remaining = Math.max(0, totalBudget);
  for (let i = 0; i < indexed.length; i += 1) {
    const entry = indexed[i];
    if (!entry) continue;
    const left = indexed.length - i;
    const share = Math.max(floor, Math.floor(remaining / left));
    const granted = Math.min(entry.need, share);
    allocations[entry.index] = granted;
    remaining = Math.max(0, remaining - granted);
  }
  return allocations;
}

/**
 * Preserves the failing tail of CI logs. When `gh run view --log-failed` contains multiple failed
 * jobs (`<job>\t<step>\t<message>`), splits the line and character budgets across every failed job
 * with per-job headers so one verbose matrix job cannot drown out another job's error.
 */
export function sliceFailedRunLogs(raw: string, tailLines = 400, maxChars = 45_000): string {
  const jobs = groupFailedLogJobs(raw);
  if (jobs.length <= 1) return sliceTailLog(raw, tailLines, maxChars);

  const headers = jobs.map(
    (job, idx) =>
      `=== Failed job ${idx + 1}/${jobs.length}: ${job.name} (${job.lines.length} lines) ===`,
  );
  const separatorChars = Math.max(0, jobs.length - 1) * 2;
  const headerChars = headers.reduce((sum, h) => sum + h.length + 1, 0);
  const bannerReserve = jobs.length * 72;
  const available = Math.max(0, maxChars - headerChars - separatorChars - bannerReserve);
  const charFloor = Math.max(40, Math.min(120, Math.floor(available / jobs.length)));
  const contentCharBudget = Math.max(jobs.length * charFloor, available);

  const lineBudgets = allocateWaterFill(
    jobs.map((j) => j.lines.length),
    Math.max(jobs.length, tailLines),
    1,
  );
  const charNeeds = jobs.map((j, idx) => {
    const keptLines = lineBudgets[idx] ?? 1;
    return j.lines.slice(-keptLines).join("\n").length;
  });
  const charBudgets = allocateWaterFill(charNeeds, contentCharBudget, charFloor);

  const sections = jobs.map((job, idx) => {
    const header = headers[idx] ?? `=== Failed job ${idx + 1}/${jobs.length}: ${job.name} ===`;
    const sliced = sliceTailLog(
      job.lines.join("\n"),
      lineBudgets[idx] ?? 1,
      charBudgets[idx] ?? charFloor,
    );
    return `${header}\n${sliced}`;
  });
  const combined = sections.join("\n\n");
  return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
}

export interface WorkflowRunMeta {
  id?: number | undefined;
  name?: string | null | undefined;
  display_title?: string | null | undefined;
  status?: string | null | undefined;
  conclusion?: string | null | undefined;
  html_url?: string | null | undefined;
  check_suite_id?: number | null | undefined;
}

export interface CheckRunDetail {
  id?: number | undefined;
  name?: string | null | undefined;
  status?: string | null | undefined;
  conclusion?: string | null | undefined;
  html_url?: string | null | undefined;
  output?:
    | {
        title?: string | null | undefined;
        summary?: string | null | undefined;
        text?: string | null | undefined;
        annotations_count?: number | null | undefined;
      }
    | null
    | undefined;
}

export interface CheckRunAnnotation {
  path?: string | null | undefined;
  start_line?: number | null | undefined;
  end_line?: number | null | undefined;
  annotation_level?: string | null | undefined;
  title?: string | null | undefined;
  message?: string | null | undefined;
  raw_details?: string | null | undefined;
}

function isMissingRunLogError(err: unknown): boolean {
  return /\blog not found\b|\bzip not found\b|\blogs? (?:are |is )?not (?:yet )?available\b/i.test(
    errorMessage(err),
  );
}

function isRunStillInProgressError(err: unknown): boolean {
  return /\bstill in progress\b|\blogs? will be available when it is complete\b/i.test(
    errorMessage(err),
  );
}

function isMissingJobApiLogError(err: unknown): boolean {
  return (
    /\b404\b|\b410\b|not found|gone/i.test(errorMessage(err)) ||
    isMissingRunLogError(err) ||
    isRunStillInProgressError(err)
  );
}

const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);

/** Formats check-run conclusions and annotations when an Actions job fails before producing step logs. */
export function formatRunFailureFallback(
  input: {
    runId?: string | undefined;
    jobId?: string | undefined;
    run?: WorkflowRunMeta | undefined;
    checks: ReadonlyArray<{
      check: CheckRunDetail;
      annotations: readonly CheckRunAnnotation[];
    }>;
  },
  maxChars = 45_000,
): string {
  const out: string[] = [];
  const label = input.run?.name || input.run?.display_title;
  const runMeta = [
    label ? label : "",
    input.run?.conclusion ? `conclusion: ${input.run.conclusion}` : "",
    input.run?.status ? `status: ${input.run.status}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const targetDesc = input.runId
    ? `workflow run ${input.runId}`
    : `workflow job ${input.jobId ?? "unknown"}`;
  out.push(`No step logs available for ${targetDesc}${runMeta ? ` (${runMeta})` : ""}.`);
  if (input.run?.html_url) {
    out.push(`URL: ${input.run.html_url}`);
  }

  for (const { check, annotations } of input.checks) {
    const checkMeta = [
      `conclusion: ${check.conclusion ?? "unknown"}`,
      check.status ? `status: ${check.status}` : "",
    ]
      .filter(Boolean)
      .join(", ");
    out.push("");
    out.push(`=== Check run: ${check.name ?? String(check.id ?? "unknown")} (${checkMeta}) ===`);
    const title = check.output?.title?.trim();
    const summary = check.output?.summary?.trim();
    if (title) out.push(`Title: ${title}`);
    if (summary && summary !== title) out.push(`Summary: ${summary}`);
    for (const ann of annotations) {
      const level = ann.annotation_level ?? "failure";
      const loc = ann.path
        ? ann.start_line
          ? `${ann.path}#L${String(ann.start_line)}`
          : ann.path
        : "";
      const msg = [ann.title?.trim(), ann.message?.trim()].filter(Boolean).join(" — ");
      out.push(`- [${level}]${loc ? ` ${loc}:` : ""} ${msg || "(empty annotation)"}`);
    }
    if (!annotations.length && !title && !summary) {
      out.push("- No annotations reported (job terminated before uploading step logs).");
    }
  }

  const joined = out.join("\n");
  if (joined.length <= maxChars) return joined;
  const suffix = `\n...[truncated to ${String(maxChars)} chars]`;
  return `${joined.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

async function fetchPreStartFailureFallback(
  cli: Cli,
  repoSlug: string,
  runId: string | undefined,
  jobId: string | undefined,
  maxChars: number,
): Promise<string | undefined> {
  let resolvedRunId = runId;
  let directCheckId: string | undefined;

  if (!resolvedRunId && jobId) {
    const jobInfo = await cli<{ run_id?: number; check_run_url?: string }>(
      ["api", `repos/${repoSlug}/actions/jobs/${jobId}`],
      { parse: "json" },
    ).catch(() => undefined);
    if (jobInfo?.run_id) {
      resolvedRunId = String(jobInfo.run_id);
    }
    const crMatch = /\/check-runs\/(\d+)$/.exec(jobInfo?.check_run_url ?? "");
    directCheckId = crMatch?.[1] ?? jobId;
  }

  let run: WorkflowRunMeta | undefined;
  let checkRuns: CheckRunDetail[] = [];

  if (resolvedRunId) {
    run = await cli<WorkflowRunMeta>(["api", `repos/${repoSlug}/actions/runs/${resolvedRunId}`], {
      parse: "json",
    }).catch(() => undefined);
    if (run?.check_suite_id) {
      const suite = await cli<{ check_runs?: CheckRunDetail[] }>(
        ["api", `repos/${repoSlug}/check-suites/${String(run.check_suite_id)}/check-runs`],
        { parse: "json" },
      ).catch(() => undefined);
      if (Array.isArray(suite?.check_runs)) {
        checkRuns = suite.check_runs;
      }
    }
  }

  if (!checkRuns.length && (directCheckId || jobId)) {
    const crId = directCheckId ?? jobId ?? "";
    const single = await cli<CheckRunDetail>(["api", `repos/${repoSlug}/check-runs/${crId}`], {
      parse: "json",
    }).catch(() => undefined);
    if (single) checkRuns = [single];
  }

  if (!run && !checkRuns.length) return undefined;

  let relevant = checkRuns;
  if (jobId) {
    const matchingJob = checkRuns.filter((cr) => String(cr.id) === (directCheckId ?? jobId));
    if (matchingJob.length) relevant = matchingJob;
  }
  if (relevant.length > 1) {
    const nonPassing = relevant.filter(
      (cr) => cr.conclusion && !PASSING_CONCLUSIONS.has(cr.conclusion),
    );
    if (nonPassing.length) relevant = nonPassing;
  }

  const capped = relevant.slice(0, 20);
  const checksWithAnnotations = await Promise.all(
    capped.map(async (check) => {
      if (check.id === undefined || check.output?.annotations_count === 0) {
        return { check, annotations: [] as CheckRunAnnotation[] };
      }
      const annotations = await cli<CheckRunAnnotation[]>(
        ["api", `repos/${repoSlug}/check-runs/${String(check.id)}/annotations`],
        { parse: "json" },
      ).catch(() => [] as CheckRunAnnotation[]);
      return {
        check,
        annotations: Array.isArray(annotations) ? annotations : [],
      };
    }),
  );

  return formatRunFailureFallback(
    { runId: resolvedRunId, jobId, run, checks: checksWithAnnotations },
    maxChars,
  );
}

interface WorkflowJobSummary {
  id?: number | undefined;
  name?: string | null | undefined;
  status?: string | null | undefined;
  conclusion?: string | null | undefined;
}

async function fetchInProgressRunFailedLogs(
  cli: Cli,
  repoSlug: string,
  runId: string,
  tailLines: number,
  maxChars: number,
): Promise<string | undefined> {
  const jobsResp = await cli<{ jobs?: WorkflowJobSummary[] }>(
    ["api", `repos/${repoSlug}/actions/runs/${runId}/jobs?per_page=100`],
    { parse: "json" },
  ).catch(() => undefined);
  const jobs = Array.isArray(jobsResp?.jobs) ? jobsResp.jobs : undefined;
  if (!jobs) {
    return fetchPreStartFailureFallback(cli, repoSlug, runId, undefined, maxChars);
  }

  const failedJobs = jobs.filter(
    (j) =>
      j.id !== undefined &&
      typeof j.conclusion === "string" &&
      j.conclusion.length > 0 &&
      !PASSING_CONCLUSIONS.has(j.conclusion),
  );
  const pendingJobs = jobs.filter((j) => j.status !== "completed");
  const passedCount = jobs.filter(
    (j) => j.status === "completed" && j.conclusion && PASSING_CONCLUSIONS.has(j.conclusion),
  ).length;

  if (failedJobs.length === 0) {
    if (pendingJobs.length > 0) {
      const activeNames = pendingJobs
        .slice(0, 10)
        .map((j) => j.name?.trim() || String(j.id ?? "job"))
        .join(", ");
      return `Workflow run ${runId} is still in progress with 0 failed jobs so far (active: ${activeNames}; completed passing: ${String(passedCount)}).`;
    }
    return fetchPreStartFailureFallback(cli, repoSlug, runId, undefined, maxChars);
  }

  const capped = failedJobs.slice(0, 10);
  const fetched = await Promise.all(
    capped.map(async (job) => {
      const jobId = String(job.id);
      let logText: string | undefined;
      try {
        logText = await cli(["api", `repos/${repoSlug}/actions/jobs/${jobId}/logs`], {
          parse: "text",
        });
      } catch (jobErr) {
        if (!isMissingJobApiLogError(jobErr)) throw jobErr;
      }
      return { job, jobId, logText: logText?.trim() ? logText : undefined };
    }),
  );

  const pendingBanner =
    pendingJobs.length > 0
      ? `[Run ${runId} still has ${String(pendingJobs.length)} job(s) in progress; showing completed failed job output]\n\n`
      : "";
  const bodyBudget = Math.max(400, maxChars - pendingBanner.length);
  const perJobLines = Math.max(10, Math.floor(tailLines / capped.length));
  const perJobChars = Math.max(300, Math.floor(bodyBudget / capped.length) - 120);

  const sections: string[] = [];
  for (const item of fetched) {
    const label = item.job.name?.trim() || item.jobId;
    const header = `=== Failed job: ${label} (job ${item.jobId}, conclusion: ${item.job.conclusion ?? "failure"}) ===`;
    if (item.logText) {
      sections.push(`${header}\n${sliceTailLog(item.logText, perJobLines, perJobChars)}`);
      continue;
    }
    const annFallback = await fetchPreStartFailureFallback(
      cli,
      repoSlug,
      runId,
      item.jobId,
      perJobChars,
    );
    if (annFallback) {
      sections.push(annFallback);
    } else {
      sections.push(`${header}\n(Step logs not yet uploaded for job ${item.jobId}.)`);
    }
  }

  const combined = `${pendingBanner}${sections.join("\n\n")}`;
  return combined.length <= maxChars ? combined : combined.slice(0, maxChars);
}

const MAX_API_GET_CHARS = 55_000;

function isGitHubUserObject(value: Record<string, unknown>): boolean {
  return (
    typeof value.login === "string" &&
    ("avatar_url" in value || "followers_url" in value || "node_id" in value)
  );
}

function compactApiValue(
  value: unknown,
  options: {
    maxStringChars: number;
    maxNestedArrayItems?: number | undefined;
    compactUsers?: boolean | undefined;
    stats: {
      truncatedStrings: number;
      truncatedArrays: Record<string, { shown: number; total: number }>;
    };
    pathKey?: string | undefined;
  },
): unknown {
  if (typeof value === "string") {
    if (value.length <= options.maxStringChars) return value;
    options.stats.truncatedStrings += 1;
    const omitted = value.length - options.maxStringChars;
    return `${value.slice(0, options.maxStringChars)}…[truncated ${String(omitted)} chars]`;
  }
  if (Array.isArray(value)) {
    const cap = options.maxNestedArrayItems;
    const sliced =
      cap !== undefined && value.length > cap
        ? (() => {
            if (options.pathKey) {
              options.stats.truncatedArrays[options.pathKey] = {
                shown: cap,
                total: value.length,
              };
            }
            return value.slice(0, cap);
          })()
        : value;
    return sliced.map((item) =>
      compactApiValue(item, {
        ...options,
        pathKey: undefined,
      }),
    );
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (options.compactUsers && isGitHubUserObject(record)) {
      return {
        login: record.login,
        ...(record.id !== undefined ? { id: record.id } : {}),
        ...(record.type !== undefined ? { type: record.type } : {}),
        ...(record.html_url !== undefined ? { html_url: record.html_url } : {}),
      };
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = compactApiValue(v, {
        ...options,
        pathKey: options.pathKey ? `${options.pathKey}.${k}` : k,
      });
    }
    return out;
  }
  return value;
}

/**
 * Ensures `github_api_get` responses stay valid, parseable JSON within `maxChars` (default 55,000)
 * so large REST payloads such as `releases/latest` are compacted cleanly rather than cut mid-JSON.
 */
export function boundApiGetResponse(raw: unknown, maxChars = MAX_API_GET_CHARS): unknown {
  if (typeof raw === "string") {
    if (raw.length <= maxChars) return raw;
    const parsed = tryParseJson(raw);
    if (parsed !== undefined) {
      return boundApiGetResponse(parsed, maxChars);
    }
    const rawLines = raw.split(/\r?\n/).filter((line) => line.length > 0);
    if (rawLines.length > 1 && rawLines.every((line) => tryParseJson(line) !== undefined)) {
      const parsedLines = rawLines.map((line) => JSON.parse(line) as unknown);
      return boundApiGetResponse(parsedLines, maxChars);
    }
    const previewBudget = Math.max(100, maxChars - 300);
    return {
      preview: raw.slice(0, previewBudget),
      truncated: true,
      totalChars: raw.length,
      hint: "Pass jq to select specific fields.",
    };
  }

  const initialSerialized = JSON.stringify(raw, null, 2);
  if (!initialSerialized || initialSerialized.length <= maxChars) {
    return raw;
  }

  if (Array.isArray(raw)) {
    const stats = {
      truncatedStrings: 0,
      truncatedArrays: {} as Record<string, { shown: number; total: number }>,
    };
    const compactedItems = raw.map((item) =>
      compactApiValue(item, {
        maxStringChars: 800,
        maxNestedArrayItems: 5,
        compactUsers: true,
        stats,
      }),
    );
    let low = 0;
    let high = compactedItems.length;
    let best: Record<string, unknown> = {
      items: [],
      truncated: true,
      shown: 0,
      total: raw.length,
      hint: "Pass jq (e.g. '.[] | {id, name}') or query.per_page to narrow results.",
    };
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = {
        items: compactedItems.slice(0, mid),
        truncated: mid < raw.length || stats.truncatedStrings > 0,
        shown: mid,
        total: raw.length,
        hint: "Pass jq (e.g. '.[] | {id, name}') or query.per_page to narrow results.",
      };
      if (JSON.stringify(candidate, null, 2).length <= maxChars) {
        best = candidate;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return best;
  }

  if (raw && typeof raw === "object") {
    const tiers: ReadonlyArray<{
      maxStringChars: number;
      maxNestedArrayItems?: number;
      compactUsers: boolean;
    }> = [
      { maxStringChars: 4_000, compactUsers: false },
      { maxStringChars: 1_200, maxNestedArrayItems: 15, compactUsers: true },
      { maxStringChars: 300, maxNestedArrayItems: 3, compactUsers: true },
    ];
    for (const tier of tiers) {
      const stats = {
        truncatedStrings: 0,
        truncatedArrays: {} as Record<string, { shown: number; total: number }>,
      };
      const compacted = compactApiValue(raw, {
        maxStringChars: tier.maxStringChars,
        maxNestedArrayItems: tier.maxNestedArrayItems,
        compactUsers: tier.compactUsers,
        stats,
      }) as Record<string, unknown>;
      const enriched: Record<string, unknown> = {
        ...compacted,
        _truncated: true,
        ...(Object.keys(stats.truncatedArrays).length
          ? { _truncatedArrays: stats.truncatedArrays }
          : {}),
        _hint: "Pass jq (e.g. '{tag_name, target_commitish, html_url}') to select specific fields.",
      };
      if (JSON.stringify(enriched, null, 2).length <= maxChars) {
        return enriched;
      }
    }

    const summary: Record<string, unknown> = {
      _truncated: true,
      _hint: "Pass jq to select specific fields.",
    };
    const omittedKeys: string[] = [];
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (v === null || typeof v === "number" || typeof v === "boolean") {
        summary[k] = v;
      } else if (typeof v === "string") {
        summary[k] = v.length <= 200 ? v : `${v.slice(0, 200)}…`;
      } else {
        omittedKeys.push(k);
        continue;
      }
      if (JSON.stringify({ ...summary, _omittedKeys: omittedKeys }, null, 2).length > maxChars) {
        delete summary[k];
        omittedKeys.push(k);
      }
    }
    if (omittedKeys.length) summary._omittedKeys = omittedKeys;
    return summary;
  }

  return raw;
}

const HEX_SHA_40_RE = /^[0-9a-f]{40}$/i;

async function readBranchRefSha(
  cli: Cli,
  repoSlug: string,
  branchName: string,
): Promise<string | undefined> {
  const encoded = encodeBranchPath(branchName);
  try {
    const res = await cli<unknown>(
      ["api", `repos/${repoSlug}/git/ref/heads/${encoded}`, "--jq", ".object.sha"],
      { parse: "text" },
    );
    const candidate =
      typeof res === "string"
        ? res.trim()
        : typeof res === "object" &&
            res !== null &&
            "object" in res &&
            typeof (res as { object?: { sha?: unknown } }).object?.sha === "string"
          ? (res as { object: { sha: string } }).object.sha.trim()
          : "";
    return HEX_SHA_40_RE.test(candidate) ? candidate.toLowerCase() : undefined;
  } catch (err) {
    if (/\b404\b|not found|cannot index array/i.test(errorMessage(err))) return undefined;
    throw err;
  }
}

/** Validates `source` is a local git repo root with `main` matching `repoSlug`, then pushes initial `main`. */
export async function seedEmptyMain(repoSlug: string, source: string): Promise<void> {
  await prepareSeedSource(repoSlug, source);
  // Skip local pre-push hooks when seeding an empty remote repo so freshly scaffolded repos
  // without installed local toolchains do not fail before CI runs on GitHub Actions.
  await runGit(
    ["push", "--no-verify", "-u", "origin", "refs/heads/main:refs/heads/main"],
    source,
    120000,
  );
}

export interface DiscussionCategory {
  id: string;
  name: string;
  slug: string;
  isAnswerable?: boolean | undefined;
}

interface RawDiscussionLabelNode {
  name?: string | null | undefined;
}

interface RawDiscussionListNode {
  id?: string | undefined;
  number?: number | undefined;
  title?: string | undefined;
  url?: string | undefined;
  createdAt?: string | undefined;
  updatedAt?: string | undefined;
  isAnswered?: boolean | undefined;
  author?: { login?: string | null | undefined } | null | undefined;
  category?: { id?: string; name?: string; slug?: string } | null | undefined;
  comments?: { totalCount?: number | undefined } | null | undefined;
  labels?: { nodes?: Array<RawDiscussionLabelNode | null> | undefined } | null | undefined;
}

interface RawDiscussionReplyNode {
  id?: string | undefined;
  body?: string | null | undefined;
  createdAt?: string | undefined;
  author?: { login?: string | null | undefined } | null | undefined;
  authorAssociation?: string | null | undefined;
  isMinimized?: boolean | undefined;
  minimizedReason?: string | null | undefined;
}

interface RawDiscussionCommentNode extends RawDiscussionReplyNode {
  replies?:
    | {
        totalCount?: number | undefined;
        nodes?: Array<RawDiscussionReplyNode | null> | undefined;
      }
    | null
    | undefined;
}

interface RawDiscussionViewNode extends RawDiscussionListNode {
  body?: string | null | undefined;
  authorAssociation?: string | null | undefined;
  comments?:
    | {
        totalCount?: number | undefined;
        pageInfo?:
          | { hasNextPage?: boolean | undefined; endCursor?: string | null | undefined }
          | null
          | undefined;
        nodes?: Array<RawDiscussionCommentNode | null> | undefined;
      }
    | null
    | undefined;
}

interface GraphqlResponse<T> {
  data?: T | undefined;
  errors?: Array<{ message?: string | undefined; type?: string | undefined }> | undefined;
}

function splitRepo(repoSlug: string): [string, string] {
  const [repoOwner = "", repoName = ""] = repoSlug.split("/");
  return [repoOwner, repoName];
}

const IS_GRAPHQL_MUTATION_RE = /^\s*mutation\b/i;
export const GRAPHQL_MUTATION_SPACING_MS = 350;

let graphqlMutationChain: Promise<void> = Promise.resolve();
let graphqlNextMutationAtMs = 0;
let graphqlSpacingMs = GRAPHQL_MUTATION_SPACING_MS;
let graphqlNow: () => number = Date.now;
let graphqlSleep: (ms: number) => Promise<void> = (ms) =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

export function resetGraphqlMutationState(options?: {
  spacingMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): void {
  graphqlMutationChain = Promise.resolve();
  graphqlNextMutationAtMs = 0;
  graphqlSpacingMs = options?.spacingMs ?? GRAPHQL_MUTATION_SPACING_MS;
  graphqlNow = options?.now ?? Date.now;
  graphqlSleep =
    options?.sleep ??
    ((ms) => (ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms))));
}

async function withGraphqlMutationLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = graphqlMutationChain;
  let release!: () => void;
  graphqlMutationChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prev;
  try {
    const waitMs = graphqlNextMutationAtMs - graphqlNow();
    if (waitMs > 0) await graphqlSleep(waitMs);
    return await fn();
  } finally {
    graphqlNextMutationAtMs = graphqlNow() + graphqlSpacingMs;
    release();
  }
}

async function runGraphql<T>(
  cli: Cli,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const execute = async (): Promise<T> => {
    const res = await cli<GraphqlResponse<T>>(["api", "graphql", "--input", "-"], {
      input: JSON.stringify({ query, variables }),
      parse: "json",
    });
    if (res?.errors?.length) {
      const msg = res.errors
        .map((e) => e.message?.trim())
        .filter(Boolean)
        .join("; ");
      throw new ToolError(msg || "GitHub GraphQL request failed.");
    }
    if (!res?.data) {
      throw new ToolError("GitHub GraphQL response did not include data.");
    }
    return res.data;
  };
  return IS_GRAPHQL_MUTATION_RE.test(query) ? withGraphqlMutationLock(execute) : execute();
}

/** Resolves a discussion category by slug first, then case-insensitive name. */
export function resolveDiscussionCategory(
  categories: readonly DiscussionCategory[],
  category: string,
): DiscussionCategory {
  const needle = category.trim().toLowerCase();
  if (!needle) {
    throw new ToolError("Discussion category must not be empty.");
  }
  const bySlug = categories.find((c) => c.slug.toLowerCase() === needle);
  if (bySlug) return bySlug;
  const byName = categories.find((c) => c.name.toLowerCase() === needle);
  if (byName) return byName;
  const available = categories.map((c) => `${c.slug} (${c.name})`).join(", ");
  throw new ToolError(
    available
      ? `Discussion category "${category}" not found. Available categories: ${available}.`
      : `Discussion category "${category}" not found (repository has no discussion categories).`,
  );
}

/** Builds a repository-scoped GitHub Discussion search query with optional category and sort qualifiers. */
export function buildDiscussionSearchQuery(input: {
  repo: string;
  search?: string | undefined;
  categorySlug?: string | undefined;
  orderBy: "UPDATED_AT" | "CREATED_AT";
  direction: "DESC" | "ASC";
}): string {
  const raw = (input.search ?? "").trim();
  if (/(?:^|[\s(])-?(?:repo|org|user):/i.test(raw)) {
    throw new ToolError(
      "Do not pass 'repo:', 'org:', or 'user:' inside search; use the `repo` parameter.",
    );
  }
  if (/(?:^|[\s(])OR(?:$|[\s)])/.test(raw)) {
    throw new ToolError("Boolean 'OR' is not allowed in scoped discussion search.");
  }
  const parts = [`repo:${input.repo}`];
  if (input.categorySlug && !/(?:^|\s)category:/i.test(raw)) {
    const safeSlug = /[\s"]/.test(input.categorySlug)
      ? `"${input.categorySlug.replace(/"/g, '\\"')}"`
      : input.categorySlug;
    parts.push(`category:${safeSlug}`);
  }
  if (!/(?:^|\s)sort:/i.test(raw)) {
    const field = input.orderBy === "CREATED_AT" ? "created" : "updated";
    parts.push(`sort:${field}-${input.direction.toLowerCase()}`);
  }
  if (raw) {
    parts.push(raw);
  }
  return parts.join(" ");
}

function formatDiscussionCategories(categories: readonly DiscussionCategory[]) {
  return categories.map((c) => ({
    id: c.id,
    name: c.name,
    slug: c.slug,
    isAnswerable: Boolean(c.isAnswerable),
  }));
}

function formatDiscussionLabels(
  labels: { nodes?: Array<RawDiscussionLabelNode | null> | undefined } | null | undefined,
): string[] {
  return (labels?.nodes ?? [])
    .map((l) => l?.name)
    .filter((name): name is string => typeof name === "string" && name.length > 0);
}

function formatDiscussionCategory(
  category: { id?: string; name?: string; slug?: string } | null | undefined,
) {
  return category
    ? { id: category.id ?? "", name: category.name ?? "", slug: category.slug ?? "" }
    : null;
}

function formatDiscussionSummary(d: RawDiscussionListNode) {
  return {
    number: d.number ?? 0,
    id: d.id ?? "",
    title: d.title ?? "",
    url: d.url ?? "",
    category: formatDiscussionCategory(d.category),
    author: d.author?.login ?? null,
    createdAt: d.createdAt ?? "",
    updatedAt: d.updatedAt ?? "",
    isAnswered: Boolean(d.isAnswered),
    commentsCount: d.comments?.totalCount ?? 0,
    labels: formatDiscussionLabels(d.labels),
  };
}

const MAX_DISCUSSION_BODY_CHARS = 12_000;
const MAX_DISCUSSION_COMMENT_CHARS = 4_000;

function capDiscussionBody(text: string | null | undefined, max: number): string {
  const s = text ?? "";
  return s.length <= max ? s : `${s.slice(0, max)}…[truncated ${String(s.length - max)} chars]`;
}

function formatDiscussionReply(r: RawDiscussionReplyNode) {
  return {
    id: r.id ?? "",
    author: r.author?.login ?? null,
    authorAssociation: r.authorAssociation ?? null,
    body: capDiscussionBody(r.body, MAX_DISCUSSION_COMMENT_CHARS),
    createdAt: r.createdAt ?? "",
    isMinimized: Boolean(r.isMinimized),
    minimizedReason: r.minimizedReason ?? null,
  };
}

const DISCUSSION_SUMMARY_FIELDS = `
  id
  number
  title
  url
  createdAt
  updatedAt
  isAnswered
  author { login }
  category { id name slug }
  comments { totalCount }
  labels(first: 10) { nodes { name } }
`;

const DISCUSSION_META_FIELDS = `
  hasDiscussionsEnabled
  discussionCategories(first: 50) {
    nodes { id name slug isAnswerable }
  }
`;

const DISCUSSION_CATEGORIES_QUERY = `
  query($owner: String!, $name: String!) {
    repository(owner: $owner, name: $name) {
      id
      ${DISCUSSION_META_FIELDS}
    }
  }
`;

const tools = [
  tool({
    name: "github_whoami",
    title: "Current GitHub identity",
    tier: "read",
    description: "Return the authenticated GitHub login for this tier's credentials.",
    run: async (_a, { cli }) =>
      pick(await cli<JsonObject>(["api", "user"], { parse: "json" }), [
        "login",
        "name",
        "type",
        "html_url",
      ]),
  }),
  tool({
    name: "github_repo_list",
    title: "List repositories",
    tier: "read",
    description:
      "Compact list of repositories for an owner (or the authenticated user) with visibility, archive, and substring filtering (up to 200 repos).",
    input: obj({
      owner: str("User or organization login; defaults to the authenticated user.", {
        pattern: OWNER_PATTERN,
      }),
      visibility: oneOf(["public", "private", "internal"], "Filter by repository visibility."),
      archived: bool("Filter by archive state (true: archived only, false: non-archived only)."),
      query: str("Case-insensitive substring filter on repository name and description.", {
        minLength: 1,
        maxLength: 128,
      }),
      limit: limit(50, 200),
    }),
    scope: (a, pcfg) => {
      const owners = pcfg.scope.owners ?? [];
      if (owners.length && !a.owner) {
        return `owner is required when providers.github.scope.owners is configured (${owners.join(", ")})`;
      }
      return a.owner ? checkOwner(a.owner, pcfg) : undefined;
    },
    run: async (a, { cli }) => {
      const args = ["repo", "list"];
      if (a.owner) args.push(notFlag(a.owner, "owner"));
      args.push("--limit", String(a.query ? 200 : a.limit));
      if (a.visibility) args.push("--visibility", a.visibility);
      if (a.archived === true) args.push("--archived");
      if (a.archived === false) args.push("--no-archived");
      args.push("--json", REPO_LIST_FIELDS);
      const repos = await cli<RawRepoListItem[]>(args, { parse: "json" });
      return filterAndFormatRepos(Array.isArray(repos) ? repos : [], a.query, a.limit);
    },
  }),
  tool({
    name: "github_repo_view",
    title: "View repository",
    tier: "read",
    description:
      "Repository metadata: default branch, visibility, description, homepage, topics, archive state.",
    input: obj({ repo }, ["repo"]),
    scope: ownerScope,
    run: (a, { cli }) =>
      cli(
        [
          "repo",
          "view",
          a.repo,
          "--json",
          "name,owner,description,homepageUrl,repositoryTopics,defaultBranchRef,visibility,isArchived,pushedAt,url",
        ],
        { parse: "json" },
      ),
  }),
  tool({
    name: "github_pr_list",
    title: "List pull requests",
    tier: "read",
    description:
      "List pull requests with review state. Supports GitHub search syntax via `search`.",
    input: obj(
      {
        repo,
        state: oneOf(["open", "closed", "merged", "all"], "PR state.", "open"),
        search: str("GitHub search query, e.g. 'author:@me review:required'.", { maxLength: 256 }),
        limit: limit(),
      },
      ["repo"],
    ),
    scope: ownerScope,
    run: (a, { cli }) => {
      const args = ["pr", "list", "-R", a.repo, "--state", a.state];
      args.push("--limit", String(a.limit), "--json", PR_FIELDS);
      if (a.search) args.push(`--search=${a.search}`);
      return cli(args, { parse: "json" });
    },
  }),
  tool({
    name: "github_pr_view",
    title: "View pull request",
    tier: "read",
    description:
      "Pull request details incl. checks rollup and changed files; optionally the unified diff.",
    input: obj(
      { repo, number, includeDiff: bool("Include the unified diff (truncated).", false) },
      ["repo", "number"],
    ),
    scope: ownerScope,
    run: async (a, { cli }) => {
      const fields = `${PR_FIELDS},body,mergeable,statusCheckRollup,files,additions,deletions`;
      const pr = await cli<JsonObject>(
        ["pr", "view", String(a.number), "-R", a.repo, "--json", fields],
        { parse: "json" },
      );
      if (a.includeDiff) {
        pr.diff = await cli(["pr", "diff", String(a.number), "-R", a.repo], { parse: "text" });
      }
      return pr;
    },
  }),
  tool({
    name: "github_pr_checks",
    title: "Pull request checks",
    tier: "read",
    description: "CI checks attached to a pull request with pass/fail/pending buckets and links.",
    input: obj({ repo, number }, ["repo", "number"]),
    scope: ownerScope,
    // gh exits 1 when checks fail and 8 when pending; the JSON is still valid.
    run: (a, { cli }) =>
      cli(
        [
          "pr",
          "checks",
          String(a.number),
          "-R",
          a.repo,
          "--json",
          "name,state,bucket,workflow,link",
        ],
        { okCodes: [0, 1, 8], parse: "json" },
      ),
  }),
  tool({
    name: "github_issue_list",
    title: "List issues",
    tier: "read",
    description: "List issues, optionally filtered by GitHub search syntax.",
    input: obj(
      {
        repo,
        state: oneOf(["open", "closed", "all"], "Issue state.", "open"),
        search: str("GitHub search query.", { maxLength: 256 }),
        limit: limit(),
      },
      ["repo"],
    ),
    scope: ownerScope,
    run: (a, { cli }) => {
      const args = ["issue", "list", "-R", a.repo, "--state", a.state, "--limit", String(a.limit)];
      args.push("--json", "number,title,author,labels,state,updatedAt,url");
      if (a.search) args.push(`--search=${a.search}`);
      return cli(args, { parse: "json" });
    },
  }),
  tool({
    name: "github_issue_view",
    title: "View issue",
    tier: "read",
    description: "Issue body, labels, assignees and comments.",
    input: obj({ repo, number }, ["repo", "number"]),
    scope: ownerScope,
    run: (a, { cli }) =>
      cli(
        [
          "issue",
          "view",
          String(a.number),
          "-R",
          a.repo,
          "--json",
          "number,title,body,author,labels,assignees,state,comments,url",
        ],
        { parse: "json" },
      ),
  }),
  tool({
    name: "github_run_list",
    title: "List workflow runs",
    tier: "read",
    description: "Recent GitHub Actions runs, filterable by branch and status.",
    input: obj(
      {
        repo,
        branch: str("Branch name.", { maxLength: 255 }),
        status: oneOf(
          ["queued", "in_progress", "completed", "failure", "success", "cancelled"],
          "Run status filter.",
        ),
        limit: limit(10, 50),
      },
      ["repo"],
    ),
    scope: ownerScope,
    run: (a, { cli }) => {
      const args = ["run", "list", "-R", a.repo, "--limit", String(a.limit), "--json", RUN_FIELDS];
      if (a.branch) args.push(`--branch=${a.branch}`);
      if (a.status) args.push("--status", a.status);
      return cli(args, { parse: "json" });
    },
  }),
  tool({
    name: "github_run_failed_logs",
    title: "Failed job logs",
    tier: "read",
    description:
      "Logs of failed steps in a workflow run or a single job (`jobId`). Splits the tail budget across failed jobs when multiple jobs fail, and fetches completed failed job logs or check annotations directly when sibling jobs in the same workflow run are still in progress.",
    input: obj(
      {
        repo,
        runId: str("Workflow run id.", { pattern: PATTERNS.numericId }),
        jobId: str("Optional workflow job id to fetch logs for a specific failed job.", {
          pattern: POSITIVE_NUMERIC_ID,
        }),
        tailLines: int("Keep the last N lines of the failed log output.", {
          minimum: 1,
          maximum: 5000,
          default: 400,
        }),
        maxChars: int("Maximum characters to return from the tail of the log.", {
          minimum: 1000,
          maximum: 55000,
          default: 45000,
        }),
      },
      ["repo"],
    ),
    scope: ownerScope,
    run: async (a, { cli }) => {
      if (!a.runId && !a.jobId) {
        throw new ToolError("Provide runId or jobId to fetch failed workflow logs.");
      }
      const args = a.jobId
        ? ["run", "view", "--job", a.jobId, "-R", a.repo, "--log-failed"]
        : ["run", "view", a.runId ?? "", "-R", a.repo, "--log-failed"];
      let raw: string;
      try {
        raw = await cli(args, { parse: "text" });
      } catch (err) {
        if (a.jobId && (isRunStillInProgressError(err) || isMissingRunLogError(err))) {
          let jobLogs: string | undefined;
          try {
            jobLogs = await cli(["api", `repos/${a.repo}/actions/jobs/${a.jobId}/logs`], {
              parse: "text",
            });
          } catch (jobErr) {
            if (!isMissingJobApiLogError(jobErr)) throw jobErr;
          }
          if (jobLogs?.trim()) {
            return sliceTailLog(jobLogs, a.tailLines, a.maxChars);
          }
          const fallback = await fetchPreStartFailureFallback(
            cli,
            a.repo,
            a.runId,
            a.jobId,
            a.maxChars,
          );
          if (fallback) return fallback;
          throw err;
        }
        if (a.runId && isRunStillInProgressError(err)) {
          const inProgressLogs = await fetchInProgressRunFailedLogs(
            cli,
            a.repo,
            a.runId,
            a.tailLines,
            a.maxChars,
          );
          if (inProgressLogs) return inProgressLogs;
          throw err;
        }
        if (!isMissingRunLogError(err)) throw err;
        const fallback = await fetchPreStartFailureFallback(
          cli,
          a.repo,
          a.runId,
          a.jobId,
          a.maxChars,
        );
        if (fallback) return fallback;
        throw err;
      }
      if (!raw.trim()) {
        const fallback = await fetchPreStartFailureFallback(
          cli,
          a.repo,
          a.runId,
          a.jobId,
          a.maxChars,
        );
        if (fallback) return fallback;
      }
      return a.jobId
        ? sliceTailLog(raw, a.tailLines, a.maxChars)
        : sliceFailedRunLogs(raw, a.tailLines, a.maxChars);
    },
  }),
  tool({
    name: "github_search_code",
    title: "Search code",
    tier: "read",
    description: "Search code across GitHub with optional owner/repo restriction.",
    input: obj(
      {
        query: str("Code search terms.", { minLength: 1, maxLength: 256 }),
        owner: str("Restrict to an owner.", { pattern: "^[A-Za-z0-9-]{1,39}$" }),
        repo,
        limit: limit(20, 100),
      },
      ["query"],
    ),
    scope: ownerScope,
    run: (a, { cli }) => {
      const args = ["search", "code", "--limit", String(a.limit), "--json", "path,repository,url"];
      if (a.owner) args.push("--owner", a.owner);
      if (a.repo) args.push("--repo", a.repo);
      args.push("--", a.query);
      return cli(args, { parse: "json" });
    },
  }),
  tool({
    name: "github_api_get",
    title: "GitHub REST GET",
    tier: "read",
    description:
      "Read-only GitHub REST call (GET only) for endpoints without a dedicated tool, e.g. 'repos/OWNER/REPO/branches/main/protection' or percent-encoded branch refs like 'repos/OWNER/REPO/branches/octocat%2Ffeat%2Fdemo'. Pass query parameters via `query` (never '?' in `path`) and `jq` to project specific fields on large endpoints such as 'releases/latest'; oversized JSON responses are compacted automatically.",
    input: obj(
      {
        path: str(
          "REST path without host or query string, e.g. repos/OWNER/REPO/pulls/1/reviews (encode '/' inside branch refs as '%2F'; pass query parameters via `query`).",
          {
            minLength: 1,
            maxLength: 500,
          },
        ),
        query: dict("Query parameters."),
        jq: str(
          "Optional jq filter expression passed to gh api --jq to select fields (e.g. '{tag_name, target_commitish, html_url}').",
          { minLength: 1, maxLength: 500 },
        ),
        paginate: bool("Fetch all pages.", false),
      },
      ["path"],
    ),
    scope: (a, pcfg) => {
      const candidates = [a.path];
      if (/%[0-9A-Fa-f]{2}/.test(a.path)) {
        try {
          let cur = a.path;
          for (let i = 0; i < 4 && /%[0-9A-Fa-f]{2}/.test(cur); i += 1) {
            cur = decodePercentOnce(cur);
            candidates.push(cur);
          }
        } catch {
          // Malformed percent-encoding is rejected in run() by validateApiGetPath.
        }
      }
      for (const candidate of candidates) {
        const match = candidate.replace(/^\/+/, "").match(/^repos\/([^/?#\\]+)(?:\/|$)/i);
        const ownerErr = match?.[1] ? checkOwner(match[1], pcfg) : undefined;
        if (ownerErr) return ownerErr;
      }
      return undefined;
    },
    run: async (a, { cli }) => {
      const { cleanPath } = validateApiGetPath(a.path);
      const args = ["api", "-X", "GET", cleanPath];
      for (const [k, v] of Object.entries(a.query ?? {})) args.push("-f", `${k}=${v}`);
      if (a.paginate) args.push("--paginate");
      if (a.jq !== undefined) {
        if (hasSingleLineControlChars(a.jq)) {
          throw new ToolError("jq filter must be a single-line expression.");
        }
        if (/(?<![.\w])env\b|\$ENV\b/.test(a.jq)) {
          throw new ToolError("jq filter must not access environment variables.");
        }
        args.push("--jq", a.jq);
      }
      const res = await cli(args);
      return boundApiGetResponse(res);
    },
  }),
  tool({
    name: "github_workflow_list",
    title: "List repository workflows",
    tier: "read",
    description:
      "List GitHub Actions workflows in a repository with their id, name, path, and active/disabled state.",
    input: obj({ repo, limit: limit(50, 100) }, ["repo"]),
    scope: ownerScope,
    run: async (a, { cli }) => {
      const res = await cli<{
        total_count?: number;
        workflows?: Array<{
          id?: number;
          name?: string;
          path?: string;
          state?: string;
          created_at?: string;
          updated_at?: string;
          html_url?: string;
        }>;
      }>(["api", `repos/${a.repo}/actions/workflows?per_page=${a.limit}`], { parse: "json" });
      const workflows = (res.workflows ?? []).map((w) => ({
        id: w.id,
        name: w.name,
        path: w.path,
        state: w.state,
        createdAt: w.created_at ?? null,
        updatedAt: w.updated_at ?? null,
        htmlUrl: w.html_url ?? null,
      }));
      return {
        repo: a.repo,
        totalCount: res.total_count ?? workflows.length,
        workflows,
      };
    },
  }),
  tool({
    name: "github_actions_inventory",
    title: "List Actions secret and variable names",
    tier: "read",
    description:
      "Read-only inventory of GitHub Actions (or Dependabot) secret names and Actions variable names for a repository or deployment environment. Never returns secret or variable values.",
    input: obj(
      {
        repo,
        environment: str(
          "Optional GitHub deployment environment name (omit for repository-level inventory).",
          { minLength: 1, maxLength: 255 },
        ),
        app: oneOf(
          ["actions", "dependabot"],
          "Secret application scope for repository inventory ('actions' or 'dependabot'; default 'actions').",
          "actions",
        ),
        includeSecrets: bool("Include secret names (default true).", true),
        includeVariables: bool(
          "Include Actions variable names without values (default true; ignored when app is 'dependabot').",
          true,
        ),
        limit: limit(100, 100),
      },
      ["repo"],
    ),
    scope: ownerScope,
    run: async (a, { cli }) => {
      const envName = a.environment?.trim();
      if (envName !== undefined) {
        if (!envName || envName.includes("..") || /[\\/\r\n\0]/.test(envName)) {
          throw new ToolError(`Invalid GitHub environment name: "${a.environment}".`);
        }
        if (a.app === "dependabot") {
          throw new ToolError(
            "Dependabot secrets are repository-scoped; omit `environment` or use app: 'actions'.",
          );
        }
      }
      if (!a.includeSecrets && (!a.includeVariables || a.app === "dependabot")) {
        throw new ToolError("Enable at least one of `includeSecrets` or `includeVariables`.");
      }

      const encodedEnv = envName ? encodeURIComponent(envName) : undefined;
      const secretsPath = encodedEnv
        ? `repos/${a.repo}/environments/${encodedEnv}/secrets?per_page=${a.limit}`
        : `repos/${a.repo}/${a.app}/secrets?per_page=${a.limit}`;
      const variablesPath = encodedEnv
        ? `repos/${a.repo}/environments/${encodedEnv}/variables?per_page=${a.limit}`
        : `repos/${a.repo}/actions/variables?per_page=${a.limit}`;

      const fetchVariables = a.includeVariables && a.app === "actions";
      const [secretsRes, variablesRes] = await Promise.all([
        a.includeSecrets
          ? cli<{
              total_count?: number;
              secrets?: Array<{ name?: string; created_at?: string; updated_at?: string }>;
            }>(["api", secretsPath], { parse: "json" })
          : Promise.resolve(null),
        fetchVariables
          ? cli<{
              total_count?: number;
              variables?: Array<{
                name?: string;
                value?: string;
                created_at?: string;
                updated_at?: string;
              }>;
            }>(["api", variablesPath], { parse: "json" })
          : Promise.resolve(null),
      ]);

      const secrets = (secretsRes?.secrets ?? []).map((s) => ({
        name: s.name,
        createdAt: s.created_at ?? null,
        updatedAt: s.updated_at ?? null,
      }));
      const variables = (variablesRes?.variables ?? []).map((v) => ({
        name: v.name,
        createdAt: v.created_at ?? null,
        updatedAt: v.updated_at ?? null,
      }));

      return {
        repo: a.repo,
        environment: envName ?? null,
        app: a.app,
        ...(a.includeSecrets
          ? { totalSecrets: secretsRes?.total_count ?? secrets.length, secrets }
          : {}),
        ...(fetchVariables
          ? { totalVariables: variablesRes?.total_count ?? variables.length, variables }
          : {}),
      };
    },
  }),
  tool({
    name: "github_deploy_key_list",
    title: "List repository deploy keys",
    tier: "read",
    description:
      "List SSH deploy keys registered on a repository (id, title, readOnly, verified, createdAt).",
    input: obj({ repo, limit: limit(30, 100) }, ["repo"]),
    scope: ownerScope,
    run: async (a, { cli }) => {
      const keys = await cli<
        Array<{
          id?: number;
          title?: string;
          read_only?: boolean;
          verified?: boolean;
          created_at?: string;
        }>
      >(["api", `repos/${a.repo}/keys?per_page=${a.limit}`], { parse: "json" });
      return (Array.isArray(keys) ? keys : []).map((k) => ({
        id: k.id,
        title: k.title,
        readOnly: Boolean(k.read_only),
        verified: Boolean(k.verified),
        createdAt: k.created_at ?? null,
      }));
    },
  }),
  tool({
    name: "github_release_list",
    title: "List releases",
    tier: "read",
    description: "Recent releases with tag, latest/draft/prerelease flags and publish date.",
    input: obj({ repo, limit: limit(10, 100) }, ["repo"]),
    scope: ownerScope,
    run: (a, { cli }) =>
      cli(
        [
          "release",
          "list",
          "-R",
          a.repo,
          "--limit",
          String(a.limit),
          "--json",
          "tagName,name,isLatest,isDraft,isPrerelease,publishedAt",
        ],
        { parse: "json" },
      ),
  }),
  tool({
    name: "github_project_list",
    title: "List projects",
    tier: "read",
    description:
      "GitHub Projects (kanban boards) of a user or organization. Needs the `project` token scope.",
    input: obj({ owner, limit: limit(30, 100) }, ["owner"]),
    scope: ownerScope,
    run: (a, { cli }) =>
      cli(["project", "list", "--owner", a.owner, "--limit", String(a.limit), "--format", "json"], {
        parse: "json",
      }),
  }),
  tool({
    name: "github_discussion_list",
    title: "List discussions",
    tier: "read",
    description:
      "List or search GitHub Discussions in a repository via GraphQL, with optional category (slug or name), search query (e.g. 'is:unanswered'), sort order, and repository discussionCategories.",
    input: obj(
      {
        repo,
        category: str("Optional discussion category slug or name (e.g. 'q-a' or 'Q&A').", {
          minLength: 1,
          maxLength: 100,
        }),
        search: str("Optional GitHub discussion search query (e.g. 'is:unanswered' or keywords).", {
          minLength: 1,
          maxLength: 256,
        }),
        orderBy: oneOf(["UPDATED_AT", "CREATED_AT"], "Discussion sort field.", "UPDATED_AT"),
        direction: oneOf(["DESC", "ASC"], "Sort direction.", "DESC"),
        limit: limit(),
      },
      ["repo"],
    ),
    scope: ownerScope,
    run: async (a, { cli }) => {
      const [repoOwner, repoName] = splitRepo(a.repo);
      let categories: DiscussionCategory[] = [];
      let hasDiscussionsEnabled = true;
      let resolvedCategory: DiscussionCategory | undefined;

      if (a.category) {
        const meta = await runGraphql<{
          repository?: {
            id?: string;
            hasDiscussionsEnabled?: boolean;
            discussionCategories?: { nodes?: DiscussionCategory[] | undefined };
          } | null;
        }>(cli, DISCUSSION_CATEGORIES_QUERY, { owner: repoOwner, name: repoName });
        if (!meta.repository) {
          throw new ToolError(`Repository "${a.repo}" was not found.`);
        }
        hasDiscussionsEnabled = meta.repository.hasDiscussionsEnabled !== false;
        categories = meta.repository.discussionCategories?.nodes ?? [];
        resolvedCategory = resolveDiscussionCategory(categories, a.category);
      }

      interface DiscussionMetaRepo {
        hasDiscussionsEnabled?: boolean;
        discussionCategories?: { nodes?: DiscussionCategory[] | undefined };
      }

      let rawTotalCount: number | undefined;
      let rawNodes: Array<RawDiscussionListNode | null> | undefined;

      if (a.search) {
        const searchQuery = buildDiscussionSearchQuery({
          repo: a.repo,
          search: a.search,
          categorySlug: resolvedCategory?.slug,
          orderBy: a.orderBy,
          direction: a.direction,
        });
        const query = resolvedCategory
          ? `
            query($searchQuery: String!, $limit: Int!) {
              search(query: $searchQuery, type: DISCUSSION, first: $limit) {
                discussionCount
                nodes { ... on Discussion { ${DISCUSSION_SUMMARY_FIELDS} } }
              }
            }
          `
          : `
            query($owner: String!, $name: String!, $searchQuery: String!, $limit: Int!) {
              repository(owner: $owner, name: $name) {
                ${DISCUSSION_META_FIELDS}
              }
              search(query: $searchQuery, type: DISCUSSION, first: $limit) {
                discussionCount
                nodes { ... on Discussion { ${DISCUSSION_SUMMARY_FIELDS} } }
              }
            }
          `;
        const data = await runGraphql<{
          repository?: DiscussionMetaRepo | null;
          search?: {
            discussionCount?: number;
            nodes?: Array<RawDiscussionListNode | null>;
          };
        }>(
          cli,
          query,
          resolvedCategory
            ? { searchQuery, limit: a.limit }
            : { owner: repoOwner, name: repoName, searchQuery, limit: a.limit },
        );
        if (!resolvedCategory) {
          if (!data.repository) throw new ToolError(`Repository "${a.repo}" was not found.`);
          hasDiscussionsEnabled = data.repository.hasDiscussionsEnabled !== false;
          categories = data.repository.discussionCategories?.nodes ?? [];
        }
        rawTotalCount = data.search?.discussionCount;
        rawNodes = data.search?.nodes;
      } else {
        const listQuery = resolvedCategory
          ? `
            query($owner: String!, $name: String!, $limit: Int!, $categoryId: ID!, $orderBy: DiscussionOrderField!, $direction: OrderDirection!) {
              repository(owner: $owner, name: $name) {
                discussions(first: $limit, categoryId: $categoryId, orderBy: { field: $orderBy, direction: $direction }) {
                  totalCount
                  nodes { ${DISCUSSION_SUMMARY_FIELDS} }
                }
              }
            }
          `
          : `
            query($owner: String!, $name: String!, $limit: Int!, $orderBy: DiscussionOrderField!, $direction: OrderDirection!) {
              repository(owner: $owner, name: $name) {
                ${DISCUSSION_META_FIELDS}
                discussions(first: $limit, orderBy: { field: $orderBy, direction: $direction }) {
                  totalCount
                  nodes { ${DISCUSSION_SUMMARY_FIELDS} }
                }
              }
            }
          `;
        const data = await runGraphql<{
          repository?:
            | (DiscussionMetaRepo & {
                discussions?: {
                  totalCount?: number;
                  nodes?: Array<RawDiscussionListNode | null>;
                };
              })
            | null;
        }>(cli, listQuery, {
          owner: repoOwner,
          name: repoName,
          limit: a.limit,
          orderBy: a.orderBy,
          direction: a.direction,
          ...(resolvedCategory ? { categoryId: resolvedCategory.id } : {}),
        });
        if (!data.repository) throw new ToolError(`Repository "${a.repo}" was not found.`);
        if (!resolvedCategory) {
          hasDiscussionsEnabled = data.repository.hasDiscussionsEnabled !== false;
          categories = data.repository.discussionCategories?.nodes ?? [];
        }
        rawTotalCount = data.repository.discussions?.totalCount;
        rawNodes = data.repository.discussions?.nodes;
      }

      const nodes = (rawNodes ?? []).filter((n): n is RawDiscussionListNode =>
        Boolean(n && typeof n.number === "number"),
      );
      return {
        repo: a.repo,
        hasDiscussionsEnabled,
        totalCount: rawTotalCount ?? nodes.length,
        discussionCategories: formatDiscussionCategories(categories),
        discussions: nodes.map(formatDiscussionSummary),
      };
    },
  }),
  tool({
    name: "github_discussion_view",
    title: "View discussion",
    tier: "read",
    description:
      "Fetch a GitHub Discussion by number via GraphQL, including node ID, body, category, authorAssociation, labels, and paginated comments with replies.",
    input: obj(
      {
        repo,
        number: int("Discussion number.", { minimum: 1 }),
        commentsLimit: limit(20, 50),
        commentsAfter: str("Optional GraphQL cursor for the next page of comments.", {
          minLength: 1,
          maxLength: 256,
        }),
        repliesLimit: int("Maximum replies per comment to return.", {
          minimum: 1,
          maximum: 20,
          default: 10,
        }),
      },
      ["repo", "number"],
    ),
    scope: ownerScope,
    run: async (a, { cli }) => {
      const [repoOwner, repoName] = splitRepo(a.repo);
      const query = `
        query($owner: String!, $name: String!, $number: Int!, $commentsLimit: Int!, $commentsAfter: String, $repliesLimit: Int!) {
          repository(owner: $owner, name: $name) {
            discussion(number: $number) {
              id
              number
              title
              body
              url
              createdAt
              updatedAt
              isAnswered
              authorAssociation
              author { login }
              category { id name slug }
              labels(first: 20) { nodes { name } }
              comments(first: $commentsLimit, after: $commentsAfter) {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes {
                  id
                  author { login }
                  authorAssociation
                  body
                  createdAt
                  isMinimized
                  minimizedReason
                  replies(first: $repliesLimit) {
                    totalCount
                    nodes {
                      id
                      author { login }
                      authorAssociation
                      body
                      createdAt
                      isMinimized
                      minimizedReason
                    }
                  }
                }
              }
            }
          }
        }
      `;
      const data = await runGraphql<{
        repository?: { discussion?: RawDiscussionViewNode | null } | null;
      }>(cli, query, {
        owner: repoOwner,
        name: repoName,
        number: a.number,
        commentsLimit: a.commentsLimit,
        commentsAfter: a.commentsAfter ?? null,
        repliesLimit: a.repliesLimit,
      });
      if (!data.repository) {
        throw new ToolError(`Repository "${a.repo}" was not found.`);
      }
      const d = data.repository.discussion;
      if (!d) {
        throw new ToolError(`Discussion #${String(a.number)} was not found in "${a.repo}".`);
      }
      return {
        id: d.id ?? "",
        number: d.number ?? a.number,
        title: d.title ?? "",
        body: capDiscussionBody(d.body, MAX_DISCUSSION_BODY_CHARS),
        url: d.url ?? "",
        category: formatDiscussionCategory(d.category),
        author: d.author?.login ?? null,
        authorAssociation: d.authorAssociation ?? null,
        createdAt: d.createdAt ?? "",
        updatedAt: d.updatedAt ?? "",
        isAnswered: Boolean(d.isAnswered),
        labels: formatDiscussionLabels(d.labels),
        commentsTotalCount: d.comments?.totalCount ?? 0,
        commentsPageInfo: {
          hasNextPage: Boolean(d.comments?.pageInfo?.hasNextPage),
          endCursor: d.comments?.pageInfo?.endCursor ?? null,
        },
        comments: (d.comments?.nodes ?? [])
          .filter((c): c is RawDiscussionCommentNode => Boolean(c))
          .map((c) => ({
            ...formatDiscussionReply(c),
            repliesTotalCount: c.replies?.totalCount ?? c.replies?.nodes?.length ?? 0,
            replies: (c.replies?.nodes ?? [])
              .filter((r): r is RawDiscussionReplyNode => Boolean(r))
              .map(formatDiscussionReply),
          })),
      };
    },
  }),

  tool({
    name: "github_pr_create",
    title: "Create pull request",
    tier: "write",
    description: "Open a pull request. Defaults to draft so humans promote it to ready.",
    input: obj(
      {
        repo,
        title: str("PR title.", { minLength: 1, maxLength: 256 }),
        body,
        base: str("Base branch.", { maxLength: 255 }),
        head: str("Head branch.", { minLength: 1, maxLength: 255 }),
        draft: bool("Open as draft.", true),
      },
      ["repo", "title", "body", "head"],
    ),
    scope: ownerScope,
    summarize: (a) =>
      `${a.repo}: ${a.head} → ${a.base ?? "(default)"} "${a.title}"${(a.draft ?? true) ? " [draft]" : ""}`,
    run: async (a, { cli }) => {
      const draft = a.draft ?? true;
      const args = ["pr", "create", "-R", a.repo, `--title=${a.title}`, `--body=${a.body}`];
      args.push(`--head=${a.head}`);
      if (a.base) args.push(`--base=${a.base}`);
      if (draft) args.push("--draft");
      let url: string;
      try {
        url = (await cli(args, { parse: "text" })).trim();
      } catch (err) {
        if (!isPrAlreadyExistsError(err)) throw err;
        const baseBranch =
          a.base ??
          (await cli<{ default_branch?: string }>(["api", `repos/${a.repo}`], { parse: "json" })
            .then((info) => info.default_branch || "main")
            .catch(() => "main"));
        const existing = await queryOpenPrByHeadBase(cli, a.repo, a.head, baseBranch).catch(
          () => undefined,
        );
        if (existing) {
          const existingBody = existing.body.replace(/\r\n/g, "\n");
          const nextBody = a.body.replace(/\r\n/g, "\n");
          let updated = false;
          if (a.head === "dev" && baseBranch === "main" && existingBody !== nextBody) {
            await cli(["pr", "edit", String(existing.number), "-R", a.repo, "--body", a.body], {
              parse: "text",
            });
            updated = true;
          }
          return {
            url: existing.url,
            repo: a.repo,
            number: existing.number,
            draft: existing.draft,
            alreadyExists: true,
            ...(updated ? { updated: true } : {}),
            watchCommand: `ops github pr-wait ${a.repo}#${String(existing.number)}`,
          };
        }
        const parsedFromErr = parseCreatedPr(errorMessage(err));
        if (parsedFromErr.number > 0) {
          return {
            url: parsedFromErr.url,
            repo: a.repo,
            number: parsedFromErr.number,
            draft,
            alreadyExists: true,
            watchCommand: `ops github pr-wait ${a.repo}#${String(parsedFromErr.number)}`,
          };
        }
        throw err;
      }
      const numMatch = /\/pull\/([0-9]+)$/.exec(url);
      if (!numMatch?.[1]) return { url, repo: a.repo, draft };
      const prNumber = Number(numMatch[1]);
      return {
        url,
        repo: a.repo,
        number: prNumber,
        draft,
        watchCommand: `ops github pr-wait ${a.repo}#${prNumber}`,
      };
    },
  }),
  tool({
    name: "github_pr_comment",
    title: "Comment on pull request",
    tier: "write",
    description: "Add a comment to a pull request.",
    input: obj({ repo, number, body }, ["repo", "number", "body"]),
    scope: ownerScope,
    summarize: (a) => `${a.repo}#${a.number}: ${a.body.slice(0, 200)}`,
    run: (a, { cli }) =>
      cli(["pr", "comment", String(a.number), "-R", a.repo, `--body=${a.body}`], {
        parse: "text",
      }),
  }),
  tool({
    name: "github_pr_edit",
    title: "Edit pull request",
    tier: "write",
    description:
      "Update a pull request's base branch, title, body, or draft state (e.g. retarget base branch, fix title, or mark ready/draft).",
    input: obj(
      {
        repo,
        number,
        base: branchRef("New base branch."),
        title: str("New PR title.", { minLength: 1, maxLength: 256 }),
        body,
        draft: bool("Convert to draft (true) or mark ready for review (false)."),
      },
      ["repo", "number"],
    ),
    scope: ownerScope,
    summarize: (a) => {
      const parts = [
        a.base ? `base→${a.base}` : "",
        a.title ? `title="${a.title.slice(0, 60)}"` : "",
        a.body ? "update body" : "",
        a.draft === true ? "mark draft" : a.draft === false ? "mark ready" : "",
      ].filter(Boolean);
      return `${a.repo}#${a.number}: ${parts.join(", ") || "no changes"}`;
    },
    run: async (a, { cli }) => {
      const patch = buildPrPatch(a);
      if (!Object.keys(patch).length && a.draft === undefined) {
        throw new ToolError("Provide at least one field to update (base, title, body, or draft).");
      }
      const n = String(a.number);
      if (Object.keys(patch).length) {
        await cli(["api", "-X", "PATCH", `repos/${a.repo}/pulls/${n}`, "--input", "-"], {
          input: JSON.stringify(patch),
          parse: "json",
        });
      }
      if (a.draft !== undefined) {
        const args = ["pr", "ready", n, "-R", a.repo, ...(a.draft ? ["--undo"] : [])];
        await cli(args, { parse: "text" });
      }
      const viewFields =
        a.draft === false ? `${PR_FIELDS},mergeable,mergeStateStatus,statusCheckRollup` : PR_FIELDS;
      const viewed = await cli<JsonObject>(["pr", "view", n, "-R", a.repo, "--json", viewFields], {
        parse: "json",
      });
      if (a.draft === false && viewed && typeof viewed === "object") {
        const rollup = classifyStatusRollup(viewed.statusCheckRollup);
        const mergeable =
          typeof viewed.mergeable === "string" ? viewed.mergeable.toUpperCase() : "";
        const mergeState =
          typeof viewed.mergeStateStatus === "string" ? viewed.mergeStateStatus.toUpperCase() : "";
        if (rollup.pending.length > 0 || mergeable === "UNKNOWN" || mergeState === "BLOCKED") {
          return {
            ...viewed,
            ...(rollup.pending.length > 0 ? { pendingChecks: rollup.pending } : {}),
            watchCommand: `ops github pr-wait ${a.repo}#${n}`,
          };
        }
      }
      return viewed;
    },
  }),
  tool({
    name: "github_pr_close",
    title: "Close pull request",
    tier: "write",
    description:
      "Close an open pull request without merging, optionally leaving a closing comment and deleting the head branch (never deletes environment branches).",
    input: obj(
      {
        repo,
        number,
        comment: str("Optional closing comment (Markdown).", { minLength: 1, maxLength: 20000 }),
        deleteBranch: bool(
          "Delete the pull request head branch after closing (never deletes environment branches).",
          false,
        ),
      },
      ["repo", "number"],
    ),
    scope: ownerScope,
    summarize: (a) =>
      `${a.repo}#${a.number}: close PR${a.deleteBranch ? " and delete branch" : ""}${a.comment ? ` ("${a.comment.slice(0, 80)}")` : ""}`,
    run: async (a, { cli }) => {
      const n = String(a.number);
      if (a.deleteBranch) {
        const pr = await cli<{ headRefName: string }>(
          ["pr", "view", n, "-R", a.repo, "--json", "headRefName"],
          { parse: "json" },
        );
        if (isEnvBranch(pr.headRefName)) {
          throw new ToolError(
            `Refusing to delete protected environment branch "${pr.headRefName}" while closing ${a.repo}#${n}.`,
          );
        }
      }
      const args = ["pr", "close", n, "--repo", notFlag(a.repo, "repo")];
      if (a.comment) args.push(`--comment=${a.comment}`);
      if (a.deleteBranch) args.push("--delete-branch");
      const output = (await cli(args, { parse: "text" })).trim();
      return {
        repo: a.repo,
        number: a.number,
        closed: true,
        deleteBranch: Boolean(a.deleteBranch),
        ...(output ? { output } : {}),
      };
    },
  }),
  tool({
    name: "github_issue_create",
    title: "Create issue",
    tier: "write",
    description: "Open an issue with optional labels.",
    input: obj(
      {
        repo,
        title: str("Issue title.", { minLength: 1, maxLength: 256 }),
        body,
        labels: list(str("Label.", { maxLength: 50 }), "Labels.", { maxItems: 10 }),
      },
      ["repo", "title", "body"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: "${a.title}"`,
    run: (a, { cli }) => {
      const args = ["issue", "create", "-R", a.repo, `--title=${a.title}`, `--body=${a.body}`];
      for (const l of a.labels ?? []) args.push(`--label=${l}`);
      return cli(args, { parse: "text" });
    },
  }),
  tool({
    name: "github_issues_import",
    title: "Import plan as issues",
    tier: "write",
    description:
      "Create a plan's epics and tasks as issues in one approved call. Each issue title starts with its key (T-012 Build the order API) and every issue gets the `plan` label; keys that already have a `plan` issue are skipped, so a re-run only creates what is missing. An existing issue is edited only to add references to issues this run created: lines of its plan body that name a new key are appended, so an epic's checklist gains its new tasks. Missing labels and milestones are created. `{{KEY}}` in a body becomes that key's issue reference (#45) once it exists, so an epic can list its tasks. Optionally adds each new issue to a Project board (needs the `project` token scope). Up to 50 issues per call; import larger plans epic by epic.",
    input: obj(
      {
        repo,
        issues: list(
          obj(
            {
              key: str("Plan key, such as T-012 or E-03.", { pattern: PLAN_KEY }),
              title: str("Title without the key.", { minLength: 1, maxLength: 200 }),
              body,
              labels: list(str("Label.", { pattern: LABEL }), "Labels.", { maxItems: 10 }),
              milestone: str("Milestone title.", { minLength: 1, maxLength: 100 }),
            },
            ["key", "title", "body"],
          ),
          "Issues in plan order.",
          { minItems: 1, maxItems: 50 },
        ),
        milestones: list(
          obj(
            {
              title: str("Milestone title.", { minLength: 1, maxLength: 100 }),
              dueOn: str("Due date (YYYY-MM-DD).", { pattern: "^\\d{4}-\\d{2}-\\d{2}$" }),
              description: str("Milestone description.", { maxLength: 2000 }),
            },
            ["title"],
          ),
          "Milestones to create when missing.",
          { maxItems: 20 },
        ),
        project: obj({ owner, number: int("Project number.", { minimum: 1 }) }, [
          "owner",
          "number",
        ]),
      },
      ["repo", "issues"],
    ),
    scope: (a, pcfg) =>
      ownerScope(a, pcfg) ?? (a.project ? checkOwner(a.project.owner, pcfg) : undefined),
    summarize: (a) =>
      `${a.repo}: create missing issues for ${a.issues.map((i) => i.key).join(", ")}${
        a.project ? ` and add them to project ${a.project.owner}#${a.project.number}` : ""
      }`,
    run: (a, { cli }) => importIssues(a, cli),
  }),
  tool({
    name: "github_issue_comment",
    title: "Comment on issue",
    tier: "write",
    description: "Add a comment to an issue.",
    input: obj({ repo, number, body }, ["repo", "number", "body"]),
    scope: ownerScope,
    summarize: (a) => `${a.repo}#${a.number}: ${a.body.slice(0, 200)}`,
    run: (a, { cli }) =>
      cli(["issue", "comment", String(a.number), "-R", a.repo, `--body=${a.body}`], {
        parse: "text",
      }),
  }),
  tool({
    name: "github_discussion_create",
    title: "Create discussion",
    tier: "write",
    description:
      "Create a GitHub Discussion on a repository, resolving `category` (slug or name) to its GraphQL categoryId (GraphQL mutations serialize automatically across parallel calls).",
    input: obj(
      {
        repo,
        category: str("Discussion category slug or name (e.g. 'general', 'q-a', 'Q&A').", {
          minLength: 1,
          maxLength: 100,
        }),
        title: str("Discussion title.", { minLength: 1, maxLength: 256 }),
        body,
      },
      ["repo", "category", "title", "body"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo} [${a.category}]: "${a.title}"`,
    run: async (a, { cli }) => {
      const [repoOwner, repoName] = splitRepo(a.repo);
      const meta = await runGraphql<{
        repository?: {
          id?: string;
          hasDiscussionsEnabled?: boolean;
          discussionCategories?: { nodes?: DiscussionCategory[] | undefined };
        } | null;
      }>(cli, DISCUSSION_CATEGORIES_QUERY, { owner: repoOwner, name: repoName });
      if (!meta.repository?.id) {
        throw new ToolError(`Repository "${a.repo}" was not found.`);
      }
      if (meta.repository.hasDiscussionsEnabled === false) {
        throw new ToolError(`GitHub Discussions are not enabled on "${a.repo}".`);
      }
      const cat = resolveDiscussionCategory(
        meta.repository.discussionCategories?.nodes ?? [],
        a.category,
      );
      const mutation = `
        mutation($repositoryId: ID!, $categoryId: ID!, $title: String!, $body: String!) {
          createDiscussion(input: {
            repositoryId: $repositoryId,
            categoryId: $categoryId,
            title: $title,
            body: $body
          }) {
            discussion {
              id
              number
              title
              url
              category { id name slug }
            }
          }
        }
      `;
      const created = await runGraphql<{
        createDiscussion?: {
          discussion?: {
            id?: string;
            number?: number;
            title?: string;
            url?: string;
            category?: { id?: string; name?: string; slug?: string } | null;
          } | null;
        } | null;
      }>(cli, mutation, {
        repositoryId: meta.repository.id,
        categoryId: cat.id,
        title: a.title,
        body: a.body,
      });
      const discussion = created.createDiscussion?.discussion;
      if (!discussion?.id) {
        throw new ToolError(`GitHub did not return a created discussion for "${a.repo}".`);
      }
      return {
        number: discussion.number ?? 0,
        id: discussion.id,
        url: discussion.url ?? "",
        title: discussion.title ?? a.title,
        category: discussion.category ?? { id: cat.id, name: cat.name, slug: cat.slug },
      };
    },
  }),
  tool({
    name: "github_discussion_comment",
    title: "Comment on discussion",
    tier: "write",
    description:
      "Add a comment (or threaded reply when `replyToId` is provided) to a GitHub Discussion (GraphQL mutations serialize automatically across parallel calls).",
    input: obj(
      {
        repo,
        number: int("Discussion number.", { minimum: 1 }),
        body,
        replyToId: str(
          "Optional parent DiscussionComment node ID (e.g. 'DC_...') to post a threaded reply.",
          { minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9_=-]{1,128}$" },
        ),
      },
      ["repo", "number", "body"],
    ),
    scope: ownerScope,
    summarize: (a) =>
      `${a.repo} discussion #${a.number}${a.replyToId ? ` (reply to ${a.replyToId})` : ""}: ${a.body.slice(0, 160)}`,
    run: async (a, { cli }) => {
      const [repoOwner, repoName] = splitRepo(a.repo);
      const lookupQuery = `
        query($owner: String!, $name: String!, $number: Int!) {
          repository(owner: $owner, name: $name) {
            discussion(number: $number) { id }
          }
        }
      `;
      const found = await runGraphql<{
        repository?: { discussion?: { id?: string } | null } | null;
      }>(cli, lookupQuery, { owner: repoOwner, name: repoName, number: a.number });
      if (!found.repository) {
        throw new ToolError(`Repository "${a.repo}" was not found.`);
      }
      const discussionId = found.repository.discussion?.id;
      if (!discussionId) {
        throw new ToolError(`Discussion #${String(a.number)} was not found in "${a.repo}".`);
      }
      const mutation = `
        mutation($input: AddDiscussionCommentInput!) {
          addDiscussionComment(input: $input) {
            comment {
              id
              url
              createdAt
            }
          }
        }
      `;
      const res = await runGraphql<{
        addDiscussionComment?: {
          comment?: { id?: string; url?: string; createdAt?: string } | null;
        } | null;
      }>(cli, mutation, {
        input: {
          discussionId,
          body: a.body,
          ...(a.replyToId ? { replyToId: a.replyToId } : {}),
        },
      });
      const comment = res.addDiscussionComment?.comment;
      if (!comment?.id) {
        throw new ToolError(
          `GitHub did not return a created comment for ${a.repo} discussion #${String(a.number)}.`,
        );
      }
      return {
        id: comment.id,
        url: comment.url ?? "",
        createdAt: comment.createdAt ?? "",
      };
    },
  }),
  tool({
    name: "github_run_rerun",
    title: "Re-run workflow",
    tier: "write",
    description: "Re-run a workflow run (failed jobs only by default).",
    input: obj(
      {
        repo,
        runId: str("Workflow run id.", { pattern: PATTERNS.numericId }),
        failedOnly: bool("Only re-run failed jobs.", true),
      },
      ["repo", "runId"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo} run ${a.runId}${a.failedOnly ? " (failed jobs)" : " (all jobs)"}`,
    run: async (a, { cli }) => {
      const output = (
        await cli(["run", "rerun", a.runId, "-R", a.repo, ...(a.failedOnly ? ["--failed"] : [])], {
          parse: "text",
        })
      ).trim();
      return {
        repo: a.repo,
        runId: a.runId,
        failedOnly: Boolean(a.failedOnly),
        output,
        watchCommand: `ops wait run ${a.repo} ${a.runId} --settle 5`,
      };
    },
  }),
  tool({
    name: "github_workflow_dispatch",
    title: "Dispatch workflow run",
    tier: "write",
    description:
      "Trigger a GitHub Actions workflow_dispatch event for a workflow file or numeric ID, with optional ref and string inputs.",
    input: obj(
      {
        repo,
        workflow: str("Workflow filename (e.g. 'deploy.yml') or numeric workflow ID.", {
          minLength: 1,
          maxLength: 128,
          pattern: WORKFLOW_PATTERN,
        }),
        ref: branchRef("Branch or tag ref to run the workflow on (defaults to default branch)."),
        inputs: dict(
          "Optional workflow_dispatch string inputs (key/value pairs, max 25 entries, each value <= 2000 chars).",
        ),
      },
      ["repo", "workflow"],
    ),
    scope: ownerScope,
    summarize: (a) => {
      const count = Object.keys(a.inputs ?? {}).length;
      return `${a.repo}: dispatch ${a.workflow}${a.ref ? ` on ${a.ref}` : ""}${count ? ` (${count} input${count === 1 ? "" : "s"})` : ""}`;
    },
    run: async (a, { cli }) => {
      const { args, inputKeys } = buildWorkflowDispatchArgs({
        repo: a.repo,
        workflow: a.workflow,
        ref: a.ref,
        inputs: a.inputs,
      });
      const output = (await cli(args, { parse: "text" })).trim();
      const runMatch = /\/actions\/runs\/([0-9]+)/.exec(output);
      return {
        repo: a.repo,
        workflow: a.workflow,
        ...(a.ref ? { ref: a.ref } : {}),
        ...(inputKeys.length ? { inputKeys } : {}),
        ...(output ? { output } : {}),
        ...(runMatch?.[1]
          ? {
              runId: runMatch[1],
              watchCommand: `ops wait run ${a.repo} ${runMatch[1]} --settle 5`,
            }
          : {}),
      };
    },
  }),
  tool({
    name: "github_workflow_set_state",
    title: "Enable or disable workflow",
    tier: "write",
    description:
      "Reversibly enable or disable a single named GitHub Actions workflow in a repository (filename e.g. 'ci.yml' or numeric workflow ID) without affecting unrelated workflows.",
    input: obj(
      {
        repo,
        workflow: str("Workflow filename (e.g. 'ci.yml') or numeric workflow ID.", {
          minLength: 1,
          maxLength: 128,
          pattern: WORKFLOW_PATTERN,
        }),
        state: oneOf(["enable", "disable"], "Target workflow state ('enable' or 'disable')."),
      },
      ["repo", "workflow", "state"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: ${a.state} workflow ${a.workflow}`,
    run: async (a, { cli }) => {
      const workflow = notFlag(a.workflow, "workflow");
      if (workflow.includes("..")) {
        throw new ToolError('Workflow identifier must not contain "..".');
      }
      const encodedWorkflow = encodeURIComponent(workflow);
      await cli(
        ["api", "-X", "PUT", `repos/${a.repo}/actions/workflows/${encodedWorkflow}/${a.state}`],
        { parse: "text" },
      );
      const updated = await cli<{
        id?: number;
        name?: string;
        path?: string;
        state?: string;
        updated_at?: string;
      }>(["api", `repos/${a.repo}/actions/workflows/${encodedWorkflow}`], { parse: "json" });
      return {
        repo: a.repo,
        workflow,
        action: a.state,
        id: updated?.id ?? null,
        name: updated?.name ?? null,
        path: updated?.path ?? null,
        state: updated?.state ?? (a.state === "enable" ? "active" : "disabled_manually"),
        updatedAt: updated?.updated_at ?? null,
      };
    },
  }),

  tool({
    name: "github_project_item_add",
    title: "Add to project",
    tier: "write",
    description:
      "Add an issue or pull request (by URL) to a GitHub Project board. Needs the `project` token scope.",
    input: obj(
      {
        owner,
        project: int("Project number.", { minimum: 1 }),
        url: str("Issue or pull request URL.", {
          pattern: "^https://github\\.com/[A-Za-z0-9-]+/[A-Za-z0-9._-]+/(issues|pull)/[0-9]+$",
        }),
      },
      ["owner", "project", "url"],
    ),
    scope: (a, pcfg) =>
      checkOwner(a.owner, pcfg) ?? checkOwner(new URL(a.url).pathname.split("/")[1] ?? "", pcfg),
    summarize: (a) => `${a.url} → project ${a.owner}#${a.project}`,
    run: (a, { cli }) =>
      cli(["project", "item-add", String(a.project), "--owner", a.owner, "--url", a.url], {
        parse: "text",
      }),
  }),
  tool({
    name: "github_pr_merge",
    title: "Merge pull request",
    tier: "write",
    description:
      "Merge a pull request under the GitOps rules: all checks green, features squash into dev (and automatically open or refresh the `chore: release` `dev -> main` promote PR with a `main...dev` commit summary), promotions into main (from dev/qa/staging or dependabot/* only) use merge commits. On single-branch repositories without dev/qa/staging, allows squash-merging a feature PR directly into main with typed confirmation (`OWNER/REPO#NUMBER`). Never bypasses protection (no --admin).",
    input: obj(
      {
        repo,
        number,
        method: oneOf(
          ["auto", "squash", "merge"],
          "Merge method; auto picks squash for features and merge for promotions.",
          "auto",
        ),
        deleteBranch: bool("Delete the head branch after merge (never env branches).", true),
        confirm: str(
          'Typed confirmation required when merging a non-promotion branch directly into main on a single-branch repository. Must equal "OWNER/REPO#NUMBER" after explicit user approval.',
          { minLength: 1, maxLength: 200 },
        ),
      },
      ["repo", "number"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo}#${a.number} via ${a.method}`,
    run: async (a, { cli }) => {
      const n = String(a.number);
      const pr = await cli<{
        baseRefName: string;
        headRefName: string;
        headRefOid: string;
        isDraft: boolean;
        state: string;
        reviewDecision: string;
        mergeable?: string;
        mergeStateStatus?: string;
      }>(
        [
          "pr",
          "view",
          n,
          "-R",
          a.repo,
          "--json",
          "baseRefName,headRefName,headRefOid,isDraft,state,reviewDecision,mergeable,mergeStateStatus",
        ],
        { parse: "json" },
      );
      if (pr.state !== "OPEN") throw new ToolError(`${a.repo}#${n} is ${pr.state}.`);
      if (pr.isDraft) throw new ToolError(`${a.repo}#${n} is a draft; mark it ready first.`);
      if (pr.reviewDecision === "CHANGES_REQUESTED") {
        throw new ToolError(`${a.repo}#${n} has requested changes.`);
      }
      const needsPromotionCheck = pr.baseRefName === "main" && !MAIN_SOURCES.test(pr.headRefName);
      const hasPromotions = needsPromotionCheck ? await hasPromotionBranches(cli, a.repo) : true;
      const method = mergeMethodFor(pr.baseRefName, pr.headRefName, a.method, {
        hasPromotionBranches: hasPromotions,
      });
      if (needsPromotionCheck && !hasPromotions) {
        const expectedConfirm = `${a.repo}#${n}`;
        if (a.confirm !== expectedConfirm) {
          throw new ToolError(
            `Confirmation mismatch. Single-branch repository "${a.repo}" has no dev/qa/staging branch; re-run with confirm="${expectedConfirm}" only after the user explicitly approves merging "${pr.headRefName}" directly into main.`,
          );
        }
      }
      // gh exits 1 when checks fail or none exist, and 8 when pending.
      const raw = await cli(["pr", "checks", n, "-R", a.repo, "--json", "name,bucket"], {
        okCodes: [0, 1, 8],
        parse: "text",
      });
      const checks = raw.trim().startsWith("[") ? (JSON.parse(raw) as CheckRun[]) : [];
      if (!checks.length) {
        assertChecksGreen(checks);
      }
      const failingChecks = checks.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
      if (failingChecks.length > 0) {
        assertChecksGreen(checks);
      }
      const pendingChecks = checks
        .filter((c) => c.bucket !== "pass" && c.bucket !== "skipping")
        .map((c) => c.name);
      if (
        pendingChecks.length > 0 &&
        pr.reviewDecision !== "REVIEW_REQUIRED" &&
        (pr.mergeStateStatus ?? "").toUpperCase() !== "DIRTY" &&
        (pr.mergeable ?? "").toUpperCase() !== "CONFLICTING" &&
        (pr.mergeStateStatus ?? "").toUpperCase() !== "BEHIND"
      ) {
        const watchCommand = `ops github pr-wait ${a.repo}#${n}`;
        return {
          merged: false,
          pending: true,
          repo: a.repo,
          number: a.number,
          mergeable: pr.mergeable ?? null,
          mergeStateStatus: pr.mergeStateStatus ?? null,
          reviewDecision: pr.reviewDecision || null,
          pendingChecks,
          watchCommand,
          message: `Checks are still pending on ${a.repo}#${n} (${pendingChecks.join(", ")}). Run \`${watchCommand}\` and merge once green.`,
        };
      }
      assertChecksGreen(checks);
      const args = ["pr", "merge", n, "-R", a.repo, `--${method}`];
      args.push("--match-head-commit", pr.headRefOid);
      if (a.deleteBranch && !isEnvBranch(pr.headRefName)) args.push("--delete-branch");
      let merged: string;
      try {
        merged = await cli(args, { parse: "text" });
      } catch (err) {
        if (isBranchPolicyMergeError(err)) {
          return await inspectBranchPolicyBlock(
            cli,
            a.repo,
            a.number,
            pr.baseRefName,
            {
              reviewDecision: pr.reviewDecision,
              mergeable: pr.mergeable,
              mergeStateStatus: pr.mergeStateStatus,
            },
            err,
          );
        }
        throw err;
      }
      if (pr.baseRefName !== "dev") return merged;
      try {
        const promotePr = await ensurePromotePr(cli, a.repo);
        return promotePr
          ? {
              merged,
              promotePr,
              watchCommand: `ops github pr-wait ${a.repo}#${promotePr.number}`,
            }
          : merged;
      } catch (err) {
        return { merged, promotePrError: redact(errorMessage(err)) };
      }
    },
  }),
  tool({
    name: "github_pr_auto_merge",
    title: "Enable or disable pull request auto-merge",
    tier: "write",
    description:
      "Enable or disable GitHub server-side auto-merge on a pull request under GitOps rules (features squash into dev; promotions into main use merge commits; single-branch repos without dev/qa/staging allow squash into main with typed confirmation; never uses --admin). When a repository lacks auto-merge or branch protection rules, fails cleanly and recommends `ops github pr-wait`.",
    input: obj(
      {
        repo,
        number,
        method: oneOf(
          ["auto", "squash", "merge"],
          "Merge method; auto picks squash for features and merge for promotions.",
          "auto",
        ),
        deleteBranch: bool("Delete the head branch after merge (never env branches).", true),
        disable: bool("Disable previously enabled auto-merge instead of enabling it.", false),
        confirm: str(
          'Typed confirmation required when enabling auto-merge for a non-promotion branch directly into main on a single-branch repository. Must equal "OWNER/REPO#NUMBER" after explicit user approval.',
          { minLength: 1, maxLength: 200 },
        ),
      },
      ["repo", "number"],
    ),
    scope: ownerScope,
    summarize: (a) =>
      `${a.disable ? "disable" : "enable"} auto-merge on ${a.repo}#${a.number}${a.disable ? "" : ` via ${a.method}`}`,
    run: async (a, { cli }) => {
      const n = String(a.number);
      if (a.disable) {
        const output = await cli(["pr", "merge", n, "-R", a.repo, "--disable-auto"], {
          parse: "text",
        });
        return { disabled: true, repo: a.repo, number: a.number, output };
      }

      const pr = await cli<{
        baseRefName: string;
        headRefName: string;
        headRefOid: string;
        isDraft: boolean;
        state: string;
        reviewDecision: string;
      }>(
        [
          "pr",
          "view",
          n,
          "-R",
          a.repo,
          "--json",
          "baseRefName,headRefName,headRefOid,isDraft,state,reviewDecision",
        ],
        { parse: "json" },
      );
      if (pr.state !== "OPEN") throw new ToolError(`${a.repo}#${n} is ${pr.state}.`);
      if (pr.isDraft) throw new ToolError(`${a.repo}#${n} is a draft; mark it ready first.`);
      if (pr.reviewDecision === "CHANGES_REQUESTED") {
        throw new ToolError(`${a.repo}#${n} has requested changes.`);
      }
      const needsPromotionCheck = pr.baseRefName === "main" && !MAIN_SOURCES.test(pr.headRefName);
      const hasPromotions = needsPromotionCheck ? await hasPromotionBranches(cli, a.repo) : true;
      const method = mergeMethodFor(pr.baseRefName, pr.headRefName, a.method, {
        hasPromotionBranches: hasPromotions,
      });
      if (needsPromotionCheck && !hasPromotions) {
        const expectedConfirm = `${a.repo}#${n}`;
        if (a.confirm !== expectedConfirm) {
          throw new ToolError(
            `Confirmation mismatch. Single-branch repository "${a.repo}" has no dev/qa/staging branch; re-run with confirm="${expectedConfirm}" only after the user explicitly approves merging "${pr.headRefName}" directly into main.`,
          );
        }
      }
      const args = [
        "pr",
        "merge",
        n,
        "-R",
        a.repo,
        "--auto",
        `--${method}`,
        "--match-head-commit",
        pr.headRefOid,
      ];
      if (a.deleteBranch && !isEnvBranch(pr.headRefName)) args.push("--delete-branch");
      try {
        const output = await cli(args, { parse: "text" });
        return { enabled: true, repo: a.repo, number: a.number, method, output };
      } catch (err) {
        const msg = errorMessage(err);
        if (/auto.?merge.*not allowed|protected branch|not enabled/i.test(msg)) {
          throw new ToolError(
            `GitHub auto-merge is not enabled on ${a.repo} (${redact(msg)}). Enable repo auto-merge + branch protection, or run \`ops github pr-wait ${a.repo}#${n}\` in the background and merge via github_pr_merge when it exits.`,
          );
        }
        throw err;
      }
    },
  }),
  tool({
    name: "github_repo_create",
    title: "Create repository",
    tier: "write",
    description:
      "Create a repository. Visibility has no default: ask the user. With `source`, pushes that local repo's main branch; then run github_repo_bootstrap.",
    input: obj(
      {
        name: str("Repository name.", { pattern: "^[A-Za-z0-9._-]{1,100}$" }),
        owner: str("Owner login; defaults to the authenticated user.", {
          pattern: OWNER_PATTERN,
        }),
        visibility,
        description: str("Short description.", { maxLength: 350 }),
        source: str("Absolute path of a local git repository to push as the initial main.", {
          maxLength: 1024,
        }),
      },
      ["name", "visibility"],
    ),
    scope: (a, pcfg) => {
      const owners = pcfg.scope.owners ?? [];
      if (owners.length && !a.owner) {
        return `owner is required when providers.github.scope.owners is configured (${owners.join(", ")})`;
      }
      const ownerErr = a.owner ? checkOwner(a.owner, pcfg) : undefined;
      if (ownerErr) return ownerErr;
      if (a.source) {
        try {
          checkPath(a.source, pcfg.scope.allowedRoots, "github");
        } catch (err) {
          return (err as Error).message;
        }
      }
      return undefined;
    },
    summarize: (a) =>
      `${a.owner ? `${a.owner}/` : ""}${a.name} (${a.visibility})${a.source ? ` from ${a.source}` : ""}`,
    run: async (a, { cli, provider }) => {
      if (a.source) {
        checkPath(a.source, provider?.scope.allowedRoots, "github");
        await validateSourceRepo(a.source);
        if (a.owner) {
          await ensureMatchingOrigin(`${a.owner}/${a.name}`, a.source);
        }
      }
      const target = a.owner ? `${a.owner}/${a.name}` : a.name;
      const args = ["repo", "create", target, `--${a.visibility}`];
      if (a.description) args.push(`--description=${a.description}`);
      const createdOutput = (await cli(args, { parse: "text" })).trim();
      if (!a.source) return createdOutput;

      const parsedSlug = parseGitHubRemote(createdOutput.split(/\r?\n/).pop() ?? "");
      let repoSlug = parsedSlug ?? (a.owner ? `${a.owner}/${a.name}` : "");
      if (!repoSlug) {
        const me = await cli<{ login?: string }>(["api", "user"], { parse: "json" });
        if (!me.login) {
          throw new ToolError("Could not determine authenticated GitHub owner for push.");
        }
        repoSlug = `${me.login}/${a.name}`;
      }
      try {
        await seedEmptyMain(repoSlug, a.source);
      } catch (err) {
        throw new ToolError(
          `Created repository ${repoSlug}, but pushing initial main failed (${errorMessage(err)}). Resolve the git error and run github_repo_bootstrap with repo="${repoSlug}" and source to finish seeding.`,
        );
      }
      return createdOutput || `https://github.com/${repoSlug}`;
    },
  }),
  tool({
    name: "github_repo_fork",
    title: "Fork repository",
    tier: "write",
    description:
      "Fork a GitHub repository into the authenticated user's account or a target organization via REST (`POST /repos/{owner}/{repo}/forks`), optionally renaming or copying only the default branch.",
    input: obj(
      {
        repo,
        org: str("Optional target organization login (defaults to authenticated user).", {
          pattern: OWNER_PATTERN,
        }),
        name: str("Optional custom repository name for the fork.", {
          pattern: REPO_NAME_PATTERN,
        }),
        defaultBranchOnly: bool(
          "Fork only the default branch instead of copying all branches and tags.",
          false,
        ),
      },
      ["repo"],
    ),
    scope: (a, pcfg) => {
      const owners = pcfg.scope.owners ?? [];
      if (owners.length && !a.org) {
        return `org is required when providers.github.scope.owners is configured (${owners.join(", ")})`;
      }
      return a.org ? checkOwner(a.org, pcfg) : undefined;
    },
    summarize: (a) =>
      `fork ${a.repo} → ${a.org ?? "(me)"}/${a.name ?? a.repo.split("/")[1] ?? ""}${a.defaultBranchOnly ? " (default branch only)" : ""}`,
    run: async (a, { cli }) => {
      assertValidRepoSlugName(splitRepo(a.repo)[1], "repo");
      const payload: Record<string, unknown> = {};
      if (a.org) payload.organization = a.org;
      if (a.name !== undefined) payload.name = assertValidRepoSlugName(a.name, "name");
      if (a.defaultBranchOnly) payload.default_branch_only = true;
      const forked = await cli<{
        full_name?: string;
        html_url?: string;
        default_branch?: string;
      }>(["api", "-X", "POST", `repos/${a.repo}/forks`, "--input", "-"], {
        input: JSON.stringify(payload),
        parse: "json",
      });
      return {
        fullName: forked.full_name ?? "",
        url: forked.html_url ?? "",
        defaultBranch: forked.default_branch ?? "",
      };
    },
  }),
  tool({
    name: "github_repo_bootstrap",
    title: "Bootstrap GitOps repository",
    tier: "write",
    description:
      "Apply the GitOps standard to a repository: push initial main from `source` when the remote repository is empty, create dev (and optional qa/staging) from main, set merge settings, labels, branch rulesets where the plan allows, and optionally link a project.",
    input: obj(
      {
        repo,
        source: str(
          "Absolute path of a local git repository whose main branch should be pushed when the remote repository is empty.",
          { minLength: 1, maxLength: 1024 },
        ),
        environments: list(
          oneOf([...OPTIONAL_ENVS], "Extra environment branch."),
          "Extra environment branches besides main and dev. Only when the user asks.",
          { maxItems: 2 },
        ),
        requiredChecks: list(
          str("Check run name.", { minLength: 1, maxLength: 100 }),
          "Required status checks besides pr-policy (e.g. CI job names).",
          { maxItems: 20 },
        ),
        project: int("Project number to link (owner's project).", { minimum: 1 }),
      },
      ["repo"],
    ),
    scope: (a, pcfg) => {
      const ownerErr = ownerScope(a, pcfg);
      if (ownerErr) return ownerErr;
      if (a.source) {
        try {
          checkPath(a.source, pcfg.scope.allowedRoots, "github");
        } catch (err) {
          return (err as Error).message;
        }
      }
      return undefined;
    },
    summarize: (a) =>
      `${a.repo}: ${a.source ? `seed main from ${a.source}; ` : ""}branches main, dev${(a.environments ?? []).map((e) => `, ${e}`).join("")}; settings, labels, rulesets${a.project ? `, project ${a.project}` : ""}`,
    run: async (a, { cli, provider }) => {
      if (a.source) checkPath(a.source, provider?.scope.allowedRoots, "github");
      const info = await cli<{ default_branch: string; visibility: string }>(
        ["api", `repos/${a.repo}`],
        { parse: "json" },
      );
      const existing = new Set(
        (
          await cli(["api", `repos/${a.repo}/branches`, "--paginate", "--jq", ".[].name"], {
            parse: "text",
          })
        )
          .split(/\r?\n/)
          .filter(Boolean),
      );
      let seededMain = false;
      if (existing.size === 0) {
        if (!a.source) {
          throw new ToolError(
            `Repository "${a.repo}" has no branches yet. Pass \`source\` (absolute path to the local git repo with an initial commit on \`main\`) to push \`main\` first, or use \`github_repo_create\` with \`source\` for new repositories.`,
          );
        }
        await seedEmptyMain(a.repo, a.source);
        seededMain = true;
        existing.add("main");
        if (info.default_branch !== "main") {
          await cli(["api", "-X", "PATCH", `repos/${a.repo}`, "-f", "default_branch=main"], {
            parse: "text",
          });
        }
      } else if (info.default_branch !== "main") {
        throw new ToolError(
          `The default branch is "${info.default_branch}". Push main and make it the default first.`,
        );
      }
      const main = await cli<{ object: { sha: string } }>(
        ["api", `repos/${a.repo}/git/ref/heads/main`],
        { parse: "json" },
      );
      const envs = ["main", "dev", ...new Set(a.environments ?? [])];
      const created: string[] = seededMain ? ["main"] : [];
      for (const b of envs) {
        if (existing.has(b)) continue;
        await cli(
          [
            "api",
            "-X",
            "POST",
            `repos/${a.repo}/git/refs`,
            "-f",
            `ref=refs/heads/${b}`,
            "-f",
            `sha=${main.object.sha}`,
          ],
          { parse: "text" },
        );
        created.push(b);
      }

      await cli(
        [
          "api",
          "-X",
          "PATCH",
          `repos/${a.repo}`,
          "-F",
          "allow_merge_commit=true",
          "-F",
          "allow_squash_merge=true",
          "-F",
          "allow_rebase_merge=false",
          "-F",
          "delete_branch_on_merge=true",
          "-F",
          "has_issues=true",
          "-F",
          "has_projects=true",
          "-f",
          "squash_merge_commit_title=PR_TITLE",
          "-f",
          "squash_merge_commit_message=PR_BODY",
          "-f",
          "merge_commit_title=PR_TITLE",
          "-f",
          "merge_commit_message=PR_BODY",
        ],
        { parse: "text" },
      );

      // GitHub Actions runs tag and release workflows on push to main without opening reverse PRs.
      await cli(
        [
          "api",
          "-X",
          "PUT",
          `repos/${a.repo}/actions/permissions/workflow`,
          "-f",
          "default_workflow_permissions=read",
          "-F",
          "can_approve_pull_request_reviews=false",
        ],
        { parse: "text" },
      );

      for (const [label, [color, description]] of Object.entries(GITOPS_LABELS)) {
        await cli(
          [
            "label",
            "create",
            label,
            "-R",
            a.repo,
            `--color=${color}`,
            `--description=${description}`,
            "--force",
          ],
          { parse: "text" },
        );
      }

      const checks = ["pr-policy", ...new Set(a.requiredChecks ?? [])];
      let rulesets: string;
      const listed = await cli(["api", `repos/${a.repo}/rulesets`], {
        okCodes: [0, 1],
        parse: "text",
      });
      if (!listed.trim().startsWith("[")) {
        rulesets = `unavailable (${listed.trim().slice(0, 200)}). Rulesets need a public repo or a paid plan; pr-policy, CI and the local hooks still enforce the flow.`;
      } else {
        const ids = new Map(
          (JSON.parse(listed) as { id: number; name: string }[]).map((r) => [r.name, r.id]),
        );
        for (const b of envs) {
          const body = rulesetFor(b, checks);
          const id = ids.get(String(body.name));
          const path = id ? `repos/${a.repo}/rulesets/${id}` : `repos/${a.repo}/rulesets`;
          await cli(["api", "-X", id ? "PUT" : "POST", path, "--input", "-"], {
            input: JSON.stringify(body),
            parse: "text",
          });
        }
        rulesets = `applied to ${envs.join(", ")} (required checks: ${checks.join(", ")})`;
      }

      let project: string | undefined;
      if (a.project) {
        const [repoOwner = "", repoName = ""] = a.repo.split("/");
        project = await cli(
          ["project", "link", String(a.project), "--owner", repoOwner, "--repo", repoName],
          { parse: "text" },
        ).then(
          () => `linked project ${a.project}`,
          (e: unknown) =>
            `not linked: ${errorMessage(e).slice(0, 200)} (needs the \`project\` token scope)`,
        );
      }

      const secrets = undefined;
      void secrets;

      return {
        repo: a.repo,
        visibility: info.visibility,
        branches: { created, existing: envs.filter((b) => !created.includes(b)) },
        settings:
          "merge commits and squash on, rebase off, delete head branches, PR title as commit title",
        labels: Object.keys(GITOPS_LABELS),
        rulesets,
        ...(project ? { project } : {}),
      };
    },
  }),

  tool({
    name: "github_repo_set_default_branch",
    title: "Set repository default branch",
    tier: "write",
    description:
      "Switch a repository's default branch on GitHub to an existing branch (e.g. migrating master → main before github_repo_bootstrap).",
    input: obj({ repo, branch: branchRef("Existing target branch name.") }, ["repo", "branch"]),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: set default branch → ${a.branch}`,
    run: async (a, { cli }) => {
      const target = assertValidBranchName(a.branch);
      const info = await cli<{ default_branch: string }>(["api", `repos/${a.repo}`], {
        parse: "json",
      });
      if (info.default_branch === target) {
        return { repo: a.repo, defaultBranch: target, changed: false };
      }
      const encoded = encodeBranchPath(target);
      await cli(["api", `repos/${a.repo}/git/ref/heads/${encoded}`], { parse: "json" }).catch(
        () => {
          throw new ToolError(`Branch "${target}" does not exist on ${a.repo}. Push it first.`);
        },
      );
      await cli(["api", "-X", "PATCH", `repos/${a.repo}`, "--input", "-"], {
        input: JSON.stringify({ default_branch: target }),
        parse: "text",
      });
      return {
        repo: a.repo,
        defaultBranch: target,
        previousDefaultBranch: info.default_branch,
        changed: true,
      };
    },
  }),

  tool({
    name: "github_repo_edit",
    title: "Edit repository metadata",
    tier: "write",
    description:
      "Update a repository's About description, homepage URL, or topics (replace via `topics`, or add/remove via `addTopics`/`removeTopics`).",
    input: obj(
      {
        repo,
        description: str("Short repository description (empty string clears).", { maxLength: 350 }),
        homepage: str("Homepage URL (https:// or http://, empty string clears).", {
          maxLength: 500,
        }),
        topics: list(
          str("GitHub topic slug (lowercase letters, digits, hyphens).", {
            pattern: TOPIC_PATTERN,
          }),
          "Replace all repository topics (max 20).",
          { maxItems: MAX_REPO_TOPICS },
        ),
        addTopics: list(
          str("Topic slug to add.", { pattern: TOPIC_PATTERN }),
          "Add topics while preserving existing ones.",
          { minItems: 1, maxItems: MAX_REPO_TOPICS },
        ),
        removeTopics: list(
          str("Topic slug to remove.", { pattern: TOPIC_PATTERN }),
          "Remove topics while preserving the rest.",
          { minItems: 1, maxItems: MAX_REPO_TOPICS },
        ),
      },
      ["repo"],
    ),
    scope: ownerScope,
    summarize: (a) => {
      const parts = [
        a.description !== undefined ? "description" : "",
        a.homepage !== undefined ? "homepage" : "",
        a.topics !== undefined ? `topics (${a.topics.length})` : "",
        a.addTopics?.length ? `+topics (${a.addTopics.length})` : "",
        a.removeTopics?.length ? `-topics (${a.removeTopics.length})` : "",
      ].filter(Boolean);
      return `${a.repo}: edit ${parts.join(", ") || "metadata"}`;
    },
    run: async (a, { cli }) => {
      const hasTopicEdit =
        a.topics !== undefined || a.addTopics !== undefined || a.removeTopics !== undefined;
      const patch = buildRepoMetadataPatch({ description: a.description, homepage: a.homepage });
      if (!Object.keys(patch).length && !hasTopicEdit) {
        throw new ToolError(
          "Provide at least one field to update (description, homepage, topics, addTopics, or removeTopics).",
        );
      }
      if (a.topics !== undefined) {
        resolveRepoTopics({
          topics: a.topics,
          addTopics: a.addTopics,
          removeTopics: a.removeTopics,
        });
      }
      let metaRes: { description?: string | null; homepage?: string | null } | undefined;
      if (Object.keys(patch).length) {
        metaRes = await cli<{ description?: string | null; homepage?: string | null }>(
          ["api", "-X", "PATCH", `repos/${a.repo}`, "--input", "-"],
          {
            input: JSON.stringify(patch),
            parse: "json",
          },
        );
      }
      let nextTopics: string[] | undefined;
      if (hasTopicEdit) {
        let current: string[] = [];
        if (a.topics === undefined) {
          const existing = await cli<{ names?: string[] }>(["api", `repos/${a.repo}/topics`], {
            parse: "json",
          });
          current = Array.isArray(existing.names) ? existing.names : [];
        }
        const names = resolveRepoTopics(
          { topics: a.topics, addTopics: a.addTopics, removeTopics: a.removeTopics },
          current,
        );
        const putRes = await cli<{ names?: string[] }>(
          ["api", "-X", "PUT", `repos/${a.repo}/topics`, "--input", "-"],
          {
            input: JSON.stringify({ names }),
            parse: "json",
          },
        );
        nextTopics = Array.isArray(putRes.names) ? putRes.names : names;
      }
      return {
        repo: a.repo,
        ...(metaRes
          ? { description: metaRes.description ?? "", homepage: metaRes.homepage ?? "" }
          : {}),
        ...(nextTopics !== undefined ? { topics: nextTopics } : {}),
      };
    },
  }),

  tool({
    name: "github_repo_rename",
    title: "Rename repository",
    tier: "write",
    description:
      'Rename a GitHub repository in place via REST PATCH (preserving repository ID, stars, issues, pull requests, and redirects, including case-only renames). Requires explicit user approval and typed confirm matching "rename:OWNER/REPO->NEW_NAME".',
    input: obj(
      {
        repo,
        newName: str("New repository name (without owner), e.g. 'my-service'.", {
          pattern: REPO_NAME_PATTERN,
        }),
        confirm: str(
          'Typed confirmation. Must equal "rename:OWNER/REPO->NEW_NAME" after explicit user approval.',
          { minLength: 1, maxLength: 250 },
        ),
      },
      ["repo", "newName", "confirm"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: rename repository → ${a.repo.split("/")[0] ?? ""}/${a.newName}`,
    run: async (a, { cli }) => {
      assertValidRepoSlugName(a.newName, "newName");
      const [repoOwner = "", currentName = ""] = a.repo.split("/");
      const expectedConfirm = repoRenameConfirmFor(a.repo, a.newName);
      if (a.confirm !== expectedConfirm) {
        throw new ToolError(
          `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after the user explicitly approves renaming "${a.repo}" to "${repoOwner}/${a.newName}".`,
        );
      }
      if (a.newName === currentName) {
        throw new ToolError(`Repository "${a.repo}" already has the exact name "${a.newName}".`);
      }
      const patched = await cli<{
        id?: unknown;
        name?: unknown;
        full_name?: unknown;
        html_url?: unknown;
      }>(["api", "-X", "PATCH", `repos/${a.repo}`, "-f", `name=${a.newName}`], {
        parse: "json",
      });
      const id = patched?.id;
      const name = patched?.name;
      const fullName = patched?.full_name;
      const htmlUrl = patched?.html_url;
      const [returnedOwner = "", returnedRepo = ""] =
        typeof fullName === "string" ? fullName.split("/") : [];
      if (
        typeof id !== "number" ||
        !Number.isInteger(id) ||
        id <= 0 ||
        name !== a.newName ||
        typeof fullName !== "string" ||
        returnedOwner.toLowerCase() !== repoOwner.toLowerCase() ||
        returnedRepo !== a.newName ||
        typeof htmlUrl !== "string" ||
        !htmlUrl.endsWith(`/${a.newName}`)
      ) {
        throw new ToolError(
          `GitHub rename verification failed for "${a.repo}" -> "${a.newName}" (received name=${JSON.stringify(name)}, full_name=${JSON.stringify(fullName)}).`,
        );
      }
      return {
        previousRepo: a.repo,
        id,
        name,
        full_name: fullName,
        html_url: htmlUrl,
      };
    },
  }),

  tool({
    name: "github_repo_archive",
    title: "Archive or unarchive repository",
    tier: "write",
    description:
      'Archive (default) or unarchive a GitHub repository. Requires explicit user approval and typed confirm matching "archive OWNER/REPO" or "unarchive OWNER/REPO".',
    input: obj(
      {
        repo,
        archived: bool("Archive (true) or unarchive (false) the repository.", true),
        confirm: str(
          'Typed confirmation. Must equal "archive OWNER/REPO" (or "unarchive OWNER/REPO" when archived is false) after explicit user approval.',
          { minLength: 1, maxLength: 200 },
        ),
      },
      ["repo", "confirm"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: ${a.archived === false ? "unarchive" : "archive"} repository`,
    run: async (a, { cli }) => {
      const expectedConfirm = repoArchiveConfirmFor(a.repo, a.archived);
      if (a.confirm !== expectedConfirm) {
        throw new ToolError(
          `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after the user explicitly approves this exact target.`,
        );
      }
      const action = a.archived ? "archive" : "unarchive";
      const output = (
        await cli(["repo", action, notFlag(a.repo, "repo"), "--yes"], { parse: "text" })
      ).trim();
      return {
        repo: a.repo,
        archived: a.archived,
        ...(output ? { output } : {}),
      };
    },
  }),

  tool({
    name: "github_branch_delete",
    title: "Delete merged remote branch",
    tier: "write",
    description:
      "Delete a remote branch after verifying it is not an environment branch, not the default branch, and has zero commits ahead of the default branch (e.g. cleaning up legacy master after migrating to main).",
    input: obj({ repo, branch: branchRef("Remote branch name to delete.") }, ["repo", "branch"]),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: delete merged branch ${a.branch}`,
    run: async (a, { cli }) => {
      const target = assertValidBranchName(a.branch);
      assertBranchDeletable(target, "", 0);
      const info = await cli<{ default_branch: string }>(["api", `repos/${a.repo}`], {
        parse: "json",
      });
      assertBranchDeletable(target, info.default_branch, 0);
      const encodedTarget = encodeBranchPath(target);
      await cli(["api", `repos/${a.repo}/git/ref/heads/${encodedTarget}`], {
        parse: "json",
      }).catch(() => {
        throw new ToolError(`Branch "${target}" does not exist on ${a.repo}.`);
      });
      const compare = await cli<{ status: string; ahead_by: number }>(
        [
          "api",
          `repos/${a.repo}/compare/${encodeBranchPath(info.default_branch)}...${encodedTarget}`,
        ],
        { parse: "json" },
      );
      assertBranchDeletable(target, info.default_branch, compare.ahead_by);
      await cli(["api", "-X", "DELETE", `repos/${a.repo}/git/refs/heads/${encodedTarget}`], {
        parse: "text",
      });
      return {
        repo: a.repo,
        deleted: target,
        comparedTo: info.default_branch,
        status: compare.status,
      };
    },
  }),

  tool({
    name: "github_secret_set_from_bitwarden",
    title: "Provision repository secret from Bitwarden",
    tier: "write",
    description:
      'Blindly provision a GitHub Actions or Dependabot repository secret directly from an unlocked Bitwarden vault item without exposing the secret value or length in agent context, logs, or files. Reads ~/.ops/bitwarden.session or host BW_SESSION live and requires typed confirm matching "secret:OWNER/REPO:SECRET_NAME".',
    input: obj(
      {
        repo,
        secretName: str(
          "GitHub repository secret name (uppercase letters, digits, underscores; cannot start with GITHUB_).",
          { pattern: GITHUB_SECRET_NAME_PATTERN },
        ),
        bitwardenItemId: str("Bitwarden item UUID (from bitwarden_search_items).", {
          minLength: 1,
          maxLength: 200,
        }),
        bitwardenField: str(
          'Bitwarden item field to extract: "password", "username", "notes", or "custom:<fieldName>".',
          {
            minLength: 1,
            maxLength: 220,
            pattern: BITWARDEN_FIELD_PATTERN,
            default: "password",
          },
        ),
        app: oneOf(["actions", "dependabot"], "Target GitHub secret application.", "actions"),
        confirm: str(
          'Typed confirmation. Must equal "secret:OWNER/REPO:SECRET_NAME" after explicit user approval.',
          { minLength: 1, maxLength: 250 },
        ),
      },
      ["repo", "secretName", "bitwardenItemId", "confirm"],
    ),
    scope: ownerScope,
    summarize: (a) =>
      `${a.repo}: set ${a.app} secret ${a.secretName} from Bitwarden item ${a.bitwardenItemId} (${a.bitwardenField})`,
    run: (a, { cli }) => provisionSecretFromBitwarden(a, cli),
  }),

  tool({
    name: "github_deploy_key_add",
    title: "Add repository deploy key",
    tier: "write",
    description:
      "Register an SSH public deploy key on a repository (defaults to read-only for safe VPS/CI cloning). Rejects private keys.",
    input: obj(
      {
        repo,
        title: str("Deploy key label (e.g. prod-vps-readonly).", { minLength: 1, maxLength: 128 }),
        key: str("OpenSSH public key string (e.g. 'ssh-ed25519 AAAA...').", {
          minLength: 20,
          maxLength: 8192,
        }),
        readOnly: bool("Restrict deploy key to read-only clone/fetch access.", true),
      },
      ["repo", "title", "key"],
    ),
    scope: ownerScope,
    summarize: (a) =>
      `${a.repo}: add ${a.readOnly === false ? "read-write" : "read-only"} deploy key "${a.title}"`,
    run: async (a, { cli }) => {
      const material = a.key.trim();
      if (/PRIVATE KEY/i.test(material)) {
        throw new ToolError("Refusing to register a private key; provide an OpenSSH public key.");
      }
      if (
        !/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-)\s+\S+/.test(material)
      ) {
        throw new ToolError("Invalid OpenSSH public key format.");
      }
      const created = await cli<{
        id?: number;
        title?: string;
        read_only?: boolean;
        verified?: boolean;
        created_at?: string;
      }>(["api", "-X", "POST", `repos/${a.repo}/keys`, "--input", "-"], {
        input: JSON.stringify({
          title: a.title,
          key: material,
          read_only: a.readOnly !== false,
        }),
        parse: "json",
      });
      return {
        repo: a.repo,
        id: created.id,
        title: created.title ?? a.title,
        readOnly: Boolean(created.read_only),
        verified: Boolean(created.verified),
        createdAt: created.created_at ?? null,
      };
    },
  }),

  tool({
    name: "github_branch_create",
    title: "Create remote branch",
    tier: "write",
    description:
      "Create a remote Git branch (such as a missing `dev` branch) from an existing branch name or 40-character commit SHA without bootstrapping or modifying repository settings/protection. Idempotent when the branch already exists.",
    input: obj(
      {
        repo,
        branch: str("New branch name to create (e.g. `dev` or `user/feat/name`).", {
          minLength: 1,
          maxLength: 200,
          pattern: "^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$",
        }),
        from: str("Source branch name or 40-char commit SHA (defaults to `main`).", {
          minLength: 1,
          maxLength: 200,
          pattern: "^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$",
          default: "main",
        }),
      },
      ["repo", "branch"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: create branch ${a.branch} from ${a.from}`,
    run: async (a, { cli }) => {
      const branch = assertValidBranchName(a.branch.trim());
      if (branch.endsWith(".lock")) {
        throw new ToolError(`Invalid branch name "${a.branch}".`);
      }
      const from = a.from.trim();
      if (
        !from ||
        from.includes("..") ||
        /^\/|\/$|\/\/|\s/.test(from) ||
        from.toLowerCase().startsWith("refs/")
      ) {
        throw new ToolError(`Invalid source ref "${a.from}".`);
      }
      const api = repoApi(a.repo, cli);
      const existingSha = await readBranchRefSha(cli, a.repo, branch);
      if (existingSha) {
        return {
          created: false,
          alreadyExists: true,
          repo: a.repo,
          branch,
          from,
          sha: existingSha,
        };
      }
      const sha = HEX_SHA_40_RE.test(from)
        ? from.toLowerCase()
        : await readBranchRefSha(cli, a.repo, from);
      if (!sha) {
        throw new ToolError(`Source ref "${from}" was not found in ${a.repo}.`);
      }
      try {
        await api.post("git/refs", { ref: `refs/heads/${branch}`, sha });
      } catch (err) {
        if (/reference already exists/i.test(errorMessage(err))) {
          const racedSha = (await readBranchRefSha(cli, a.repo, branch)) ?? sha;
          return {
            created: false,
            alreadyExists: true,
            repo: a.repo,
            branch,
            from,
            sha: racedSha,
          };
        }
        throw err;
      }
      return {
        created: true,
        alreadyExists: false,
        repo: a.repo,
        branch,
        from,
        sha,
      };
    },
  }),

  tool({
    name: "github_release_create",
    title: "Create release",
    tier: "write",
    description:
      "Create a GitHub release and Git tag on a branch or commit SHA (supports Markdown release notes, auto-generated notes, draft, and prerelease flags).",
    input: obj(
      {
        repo,
        tag: str("Release tag name (e.g. v2.0.1).", {
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]*$",
        }),
        target: str(
          "Target branch name or commit SHA to tag (defaults to the repository default branch).",
          { minLength: 1, maxLength: 255, pattern: "^[A-Za-z0-9._/-]+$" },
        ),
        title: str("Release title (defaults to tag).", { minLength: 1, maxLength: 256 }),
        notes: str("Release notes body (Markdown).", { maxLength: 65_536 }),
        generateNotes: bool("Automatically generate release notes from commits and PRs.", false),
        draft: bool("Create as a draft release.", false),
        prerelease: bool("Mark as a prerelease.", false),
        latest: bool("Explicitly mark as latest release (omit to let GitHub decide)."),
      },
      ["repo", "tag"],
    ),
    scope: ownerScope,
    summarize: (a) =>
      `${a.repo}: create ${a.draft ? "draft " : ""}release ${a.tag}${a.target ? ` on ${a.target}` : ""}`,
    run: async (a, { cli }) => {
      const args = ["release", "create", notFlag(a.tag, "tag"), "-R", a.repo];
      if (a.target) args.push("--target", notFlag(a.target, "target"));
      if (a.title) args.push("--title", a.title);
      if (a.notes !== undefined) {
        args.push("--notes-file", "-");
      } else if (!a.generateNotes) {
        args.push("--notes", "");
      }
      if (a.generateNotes) args.push("--generate-notes");
      if (a.draft) args.push("--draft");
      if (a.prerelease) args.push("--prerelease");
      if (a.latest === true) args.push("--latest");
      if (a.latest === false) args.push("--latest=false");
      const url = (
        await cli(args, {
          ...(a.notes !== undefined ? { input: a.notes } : {}),
          parse: "text",
        })
      ).trim();
      return {
        repo: a.repo,
        tag: a.tag,
        target: a.target ?? null,
        draft: Boolean(a.draft),
        prerelease: Boolean(a.prerelease),
        url,
      };
    },
  }),

  tool({
    name: "github_release_edit",
    title: "Edit release",
    tier: "write",
    description:
      "Update an existing GitHub release's title, notes, draft/prerelease status, or latest flag.",
    input: obj(
      {
        repo,
        tag: str("Existing release tag name.", {
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]*$",
        }),
        title: str("Updated release title.", { minLength: 1, maxLength: 256 }),
        notes: str("Updated release notes body (Markdown).", { maxLength: 65_536 }),
        draft: bool("Set draft status."),
        prerelease: bool("Set prerelease status."),
        latest: bool("Set latest release flag."),
      },
      ["repo", "tag"],
    ),
    scope: ownerScope,
    summarize: (a) => `${a.repo}: edit release ${a.tag}`,
    run: async (a, { cli }) => {
      const args = ["release", "edit", notFlag(a.tag, "tag"), "-R", a.repo];
      if (a.title) args.push("--title", a.title);
      if (a.notes !== undefined) args.push("--notes-file", "-");
      if (a.draft !== undefined) args.push(a.draft ? "--draft" : "--draft=false");
      if (a.prerelease !== undefined)
        args.push(a.prerelease ? "--prerelease" : "--prerelease=false");
      if (a.latest !== undefined) args.push(a.latest ? "--latest" : "--latest=false");
      if (args.length === 5) {
        throw new ToolError(
          "Provide at least one field to update (title, notes, draft, prerelease, latest).",
        );
      }
      const url = (
        await cli(args, {
          ...(a.notes !== undefined ? { input: a.notes } : {}),
          parse: "text",
        })
      ).trim();
      return { repo: a.repo, tag: a.tag, url };
    },
  }),

  tool({
    name: "github_release_delete",
    title: "Delete release",
    tier: "privileged",
    description:
      "Delete a GitHub release (and optionally its Git tag). Published releases may be referenced by external packages or DOIs.",
    input: obj(
      {
        repo,
        tag: str("Release tag name to delete.", {
          minLength: 1,
          maxLength: 128,
          pattern: "^[A-Za-z0-9][A-Za-z0-9._+-]*$",
        }),
        cleanupTag: bool("Also delete the associated Git tag on GitHub.", false),
      },
      ["repo", "tag"],
    ),
    confirmHint: '"OWNER/REPO:TAG"',
    confirm: (a) => `${a.repo}:${a.tag}`,
    scope: ownerScope,
    summarize: (a) => `${a.repo}: delete release ${a.tag}${a.cleanupTag ? " (and tag)" : ""}`,
    run: async (a, { cli }) => {
      const args = ["release", "delete", notFlag(a.tag, "tag"), "-R", a.repo, "--yes"];
      if (a.cleanupTag) args.push("--cleanup-tag");
      await cli(args, { parse: "text" });
      return { repo: a.repo, deleted: a.tag, cleanupTag: Boolean(a.cleanupTag) };
    },
  }),

  tool({
    name: "github_repo_set_visibility",
    title: "Change repository visibility",
    tier: "privileged",
    description:
      "Make a repository public or private. Public exposes all history; scan it for secrets first.",
    input: obj({ repo, visibility }, ["repo", "visibility"]),
    confirmHint: '"OWNER/REPO:public" or "OWNER/REPO:private"',
    confirm: (a) => `${a.repo}:${a.visibility}`,
    scope: ownerScope,
    summarize: (a) => `${a.repo} → ${a.visibility}`,
    run: (a, { cli }) =>
      cli(
        [
          "repo",
          "edit",
          a.repo,
          "--visibility",
          a.visibility,
          "--accept-visibility-change-consequences",
        ],
        { parse: "text" },
      ),
  }),
];

const gh = String.raw`\bgh(\.exe)?\s+`;
const shellRules: ShellRule[] = [
  {
    id: "gh-repo-delete",
    decision: "deny",
    re: new RegExp(`${gh}repo\\s+delete\\b`, "i"),
    reason: "Deleting repositories is not allowed from the agent.",
  },
  {
    id: "gh-merge-admin",
    decision: "deny",
    re: new RegExp(`${gh}pr\\s+merge\\b.*--admin\\b`, "i"),
    reason: "Bypassing branch protection (--admin) is not allowed.",
  },
  {
    id: "gh-use-mcp",
    decision: "deny",
    re: new RegExp(`${gh}(pr|issue|run|workflow|repo|release|search|project|api)(?=\\s|$)`, "i"),
    reason:
      "Use ops-github MCP tools instead of raw `gh` (`github_pr_list`, `github_pr_view`, `github_pr_checks`, `github_pr_create`, `github_pr_edit`, `github_pr_close`, `github_pr_comment`, `github_pr_merge`, `github_pr_auto_merge`, `github_issue_*`, `github_discussion_*`, `github_run_*`, `github_workflow_dispatch`, `github_repo_*`, `github_secret_set_from_bitwarden`, `github_release_*`, `github_search_code`, `github_project_*`, `github_api_get`), or `ops github pr-wait <owner/repo>#<n>` for event-driven CI waiting. Keep `gh auth`, `gh --version`/`--help`, and `gh secret|variable` for setup and variables.",
  },
  {
    id: "gh-secret",
    decision: "ask",
    re: new RegExp(`${gh}(secret|variable)\\s+(set|delete|remove)\\b`, "i"),
    reason: "Changing Actions secrets or variables.",
  },
];

const provider: Provider = {
  id: "github",
  displayName: "GitHub",
  version: "1.0.0",
  bin: "gh",
  setup: [{ bin: "gh", winget: "GitHub.cli", brew: "gh", docs: "https://cli.github.com" }],
  onboarding: {
    whoami: "github_whoami",
    signIn: {
      command: "gh auth login --web --git-protocol https --scopes project",
      note: "opens the browser with a one-time code; `project` is for the project-board tools",
    },
  },
  baseEnv: { GH_PROMPT_DISABLED: "1", NO_COLOR: "1", GH_NO_UPDATE_NOTIFIER: "1" },
  instructions: {
    read: "Read-only GitHub access (repos, PRs, issues, discussions, Actions). Prefer these tools for investigation.",
    write:
      "GitHub write access. Every call requires user approval; privileged tools require typed confirmation.",
  },
  tools,
  shellRules,
};

export default provider;
