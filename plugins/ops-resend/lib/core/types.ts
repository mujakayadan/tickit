// GENERATED from packages/core/types.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import type { Schema } from "./schema-helpers.ts";

export type Tier = "read" | "write" | "privileged";
export type ServerTier = "read" | "write";
export type Decision = "allow" | "ask" | "deny";
export type ToolClass = Tier | "unknown";

export type Args = Record<string, unknown>;
export type JsonObject = Record<string, unknown>;

export interface Credentials {
  env: Record<string, string>;
  args: string[];
}

/** Union of every provider's `scope` settings; each provider reads only its own keys. */
export interface ProviderScope {
  owners?: string[];
  protectedTags?: string[];
  teamId?: string | null;
  allowedTeams?: string[];
  allowedRegions?: string[];
  allowedAccounts?: string[];
  allowedRoots?: string[];
  allowedRecipientDomains?: string[];
}

export interface DomainRegistrantConfig {
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  email?: string | null;
  company?: string | null;
  address?: string | null;
  city?: string | null;
  state?: string | null;
  zip?: string | null;
  country?: string | null;
}

export interface ProviderConfig {
  allowPrivileged: boolean;
  credentials: { read: Credentials; write: Credentials };
  scope: ProviderScope;
  defaultRegion?: string | null;
  timeZone?: string | null;
  /** Preferred account email when the provider has several stored identities. */
  account?: string | null;
  /** Optional local-only domain registrant defaults (e.g. for vercel_domain_buy). */
  registrant?: DomainRegistrantConfig | null;
  /** Chrome/Chromium/Edge executable for mermaid-cli. */
  browserPath?: string | null;
  /** TeX engine used when a LaTeX tool call doesn't pick one. */
  engine?: string | null;
  source?: string | null;
  ref?: string | null;
}

export interface ThirdPartyMcpPolicy extends Record<ToolClass, Decision> {
  trustedServers: string[];
  serverOverrides: Record<string, Partial<Record<ToolClass, Decision>>>;
  deniedTools: string[];
}

export interface MemoryHarvestConfig {
  /** After each user turn, ask the agent to store lasting facts (still needs approval). */
  enabled: boolean;
  /** Harvest follow-ups per user prompt. */
  maxRounds: number;
}

export interface MemoryConfig {
  harvest: MemoryHarvestConfig;
}

export interface Config {
  audit: { enabled: boolean; dir: string | null; maxFieldChars: number };
  execution: { timeoutMs: number; maxOutputChars: number };
  providers: Record<string, Partial<ProviderConfig>>;
  thirdPartyMcp: ThirdPartyMcpPolicy;
  guardrails: { shell: { overrides: Record<string, Decision> } };
  prompts: { blockSecrets: boolean };
  review: ReviewConfig;
  memory: MemoryConfig;
  suite: { disabledPlugins: string[] };
}

export type ReviewLensId = "security" | "performance" | "standards" | "docs";

export interface ReviewConfig {
  enabled: boolean;
  lenses: Record<ReviewLensId, boolean>;
  /** Follow-up review requests per user prompt; fixes made during a review are not re-reviewed beyond this. */
  maxRounds: number;
  /** Turns with fewer changed lines and no static hints are not reviewed. */
  minChangedLines: number;
  /** Changed files listed in the review request. */
  maxFiles: number;
  /** Workspace-relative path regexes that are never reviewed. */
  ignore: string[];
}

export interface CliOptions {
  okCodes?: number[];
  input?: string;
  parse?: "auto" | "json" | "text";
  withBaseArgs?: boolean;
  timeoutMs?: number;
  cwd?: string;
  env?: Record<string, string>;
}

/** Runs the provider CLI with this tier's credentials. JSON output is typed by the caller. */
export interface Cli {
  (args: string[], options: CliOptions & { parse: "text" }): Promise<string>;
  <T = unknown>(args: string[], options?: CliOptions): Promise<T>;
}

export interface ClientInfo {
  name: string;
  version?: string | undefined;
}

export interface ToolContext {
  tier: Tier;
  cfg: Config;
  provider: ProviderConfig;
  cli: Cli;
  clientInfo?: ClientInfo | undefined;
}

export interface Tool<A extends object = Args> {
  name: string;
  title: string;
  tier: Tier;
  description: string;
  input?: Schema<A>;
  /** Privileged tools: the exact `confirm` value the user must type. */
  confirm?(args: NoInfer<A>): string;
  confirmHint?: string;
  summarize?(args: NoInfer<A>): string;
  /** Returns a reason string when the call is outside the configured scope. */
  scope?(
    args: NoInfer<A>,
    provider: ProviderConfig,
    ctx: ToolContext,
  ): string | undefined | Promise<string | undefined>;
  run(args: NoInfer<A>, ctx: ToolContext): unknown;
}

export type HarnessId =
  | "canonical"
  | "cursor"
  | "antigravity"
  | "claude-code"
  | "codex"
  | "gemini-cli"
  | "opencode"
  | "copilot";

export type CanonicalHookEvent =
  | "sessionStart"
  | "beforePrompt"
  | "beforeShell"
  | "beforeMcp"
  | "afterShell"
  | "afterMcp"
  | "afterFileEdit"
  | "preToolUse"
  | "postToolUse"
  | "stop";

export type HookDecision = "allow" | "ask" | "deny" | "force_ask";

export type RuleTrigger = "always_on" | "glob" | "model_decision" | "manual";

export interface CanonicalRule {
  name: string;
  description?: string | undefined;
  trigger: RuleTrigger;
  globs?: string[] | undefined;
  content: string;
  sourcePath?: string | undefined;
}

export interface CanonicalHookInput {
  harness: HarnessId;
  event: CanonicalHookEvent;
  conversationId?: string | undefined;
  cwd?: string | undefined;
  workspaceRoots?: string[] | undefined;
  prompt?: string | undefined;
  command?: string | undefined;
  mcpServer?: string | undefined;
  mcpTool?: string | undefined;
  toolName?: string | undefined;
  toolInput?: unknown;
  filePath?: string | undefined;
  edits?: Array<{ oldString?: string | undefined; newString?: string | undefined }> | undefined;
  output?: string | undefined;
  resultJson?: string | undefined;
  error?: string | undefined;
  status?: string | undefined;
  loopCount?: number | undefined;
  continuationActive?: boolean | undefined;
  terminationReason?: string | undefined;
  raw?: Record<string, unknown> | undefined;
}

export interface CanonicalHookResult {
  decision?: HookDecision | undefined;
  continue?: boolean | undefined;
  reason?: string | undefined;
  userMessage?: string | undefined;
  agentMessage?: string | undefined;
  followupMessage?: string | undefined;
  additionalContext?: string | undefined;
  overwrite?: Record<string, unknown> | undefined;
}

export interface ShellRule {
  id: string;
  decision: Decision;
  re: RegExp;
  reason: string;
  /** Applies the rule only in some contexts (e.g. inside a uv project). */
  when?(payload: CanonicalHookInput): boolean;
}

/** How `ops setup` installs a binary; it prefers pnpm, then winget on Windows or Homebrew elsewhere. */
export interface Install {
  bin: string;
  /** npm package installed into the suite's tools directory (no admin rights, no PATH change). */
  pnpm?: string;
  /** winget package id. */
  winget?: string;
  /** Homebrew formula, or `--cask <name>`. */
  brew?: string;
  /** Where to get it when no method applies. */
  docs: string;
  /** Needed only for some features; installed with `ops setup --optional`. */
  optional?: string;
}

/** How `ops doctor` decides a provider is ready, and what it tells the user when it isn't. */
export interface Onboarding {
  /** Read tool returning the signed-in identity; doctor runs it once per credential tier. */
  whoami?: string;
  /** Read tool returning `{ ready }` (or `{ engines }`) for a local toolchain. */
  status?: string;
  /** Sign-in command for ops doctor (provider CLI login). Never pass tokens through chat. */
  signIn?: { command: string; note?: string };
  /** Skill with the full setup walkthrough. */
  skill?: string;
}

/** Kill a CLI child when stdout/stderr matches; `message` becomes `CommandResult.abortMessage`. */
export interface AbortPattern {
  re: RegExp;
  message: string;
}

export interface Provider {
  id: string;
  displayName: string;
  version: string;
  bin: string;
  baseArgs?: string[];
  baseEnv?: Record<string, string>;
  /**
   * Fail fast when a CLI prints an interactive prompt that would hang MCP
   * (e.g. m365 device-code). Matching only considers the first characters of
   * output so large Graph payloads cannot false-trigger.
   */
  cliAbortPatterns?: AbortPattern[];
  /** Extra binaries the tools need besides `bin`. */
  requires?: string[];
  /** Install recipes for `bin` and `requires`. */
  setup?: Install[];
  onboarding?: Onboarding;
  instructions?: Partial<Record<ServerTier, string>>;
  tools: Tool[];
  shellRules?: ShellRule[];
}
