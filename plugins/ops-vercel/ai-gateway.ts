import {
  assertBlindEnvFilePath,
  createBitwardenLoginInMemory,
  maskSecretsInText,
  resolveBitwardenSessionToken,
  resolveBwBinary,
  writeBlindEnvUpdates,
} from "./lib/core/blind-secrets.ts";
import { redact } from "./lib/core/redact.ts";
import { ToolError } from "./lib/core/schema-helpers.ts";
import type { Cli, ProviderConfig, ToolContext } from "./lib/core/types.ts";

export const AI_GATEWAY_EXPIRATIONS = ["7d", "30d", "60d", "90d", "1y", "none"] as const;
export type AiGatewayExpiration = (typeof AI_GATEWAY_EXPIRATIONS)[number];

export const AI_GATEWAY_REFRESH_PERIODS = ["daily", "weekly", "monthly", "none"] as const;
export type AiGatewayRefreshPeriod = (typeof AI_GATEWAY_REFRESH_PERIODS)[number];

const ALLOWED_ALERT_THRESHOLDS = new Set([50, 75, 100]);

interface RawTeamEntry {
  id?: string;
  slug?: string;
  name?: string;
  billing?: {
    plan?: string;
    status?: string;
    trial?: unknown;
  };
}

interface RawCatalogModel {
  id?: string;
  name?: string;
  type?: string;
  context_window?: number;
  max_tokens?: number;
  zdr?: string;
  audited_zdr?: string;
  strict_audited_zdr?: string;
  no_training?: string;
  tags?: string[];
  deprecated_at?: number;
  pricing?: {
    input?: string;
    output?: string;
  };
}

interface RawEndpointInfo {
  provider_name?: string;
  has_zdr?: boolean;
  has_audited_zdr?: boolean;
  has_no_training?: boolean;
  status?: number;
  uptime_last_1h?: number;
  latency_last_1h?: { p50?: number; p95?: number } | null;
  pricing?: { prompt?: string; completion?: string };
}

interface RawApiKeyEntry {
  id?: string;
  name?: string;
  purpose?: string;
  projectId?: string | null;
  expiresAt?: number | null;
  activeAt?: number | null;
  createdAt?: number | null;
  leakedAt?: number | null;
}

interface RawBudgetEntry {
  id?: string;
  scopeType?: string;
  scope?: string;
  scopeId?: string;
  scopeName?: string;
  amount?: number;
  limit?: number;
  spent?: number;
  usage?: number;
  refreshPeriod?: string;
}

interface RawRoutingRule {
  id?: string;
  type?: string;
  enabled?: boolean;
  description?: string;
  match?: unknown;
  action?: unknown;
  shadowedBy?: string | null;
}

interface RawGatewayRequest {
  timestamp?: string;
  aiModel?: string;
  aiProvider?: string;
  httpStatus?: number;
  authMethod?: string;
  spendAttribution?: string;
}

function scopeCliArgs(pcfg: ProviderConfig): string[] {
  return pcfg.scope.teamId ? ["--scope", pcfg.scope.teamId] : [];
}

async function safeCliJson<T>(cli: Cli, args: string[]): Promise<T | null> {
  try {
    return await cli<T>(args, { parse: "json" });
  } catch {
    return null;
  }
}

function matchValueTargetsModel(node: unknown, needle: string): boolean {
  if (typeof node === "string") {
    const s = node.trim().toLowerCase();
    if (s === needle || s === "*") return true;
    if (s.endsWith("/*")) return needle.startsWith(s.slice(0, -1));
    return false;
  }
  if (Array.isArray(node)) {
    return node.some((item) => matchValueTargetsModel(item, needle));
  }
  if (node && typeof node === "object") {
    return Object.values(node).some((val) => matchValueTargetsModel(val, needle));
  }
  return false;
}

function ruleTargetsModel(rule: { match?: unknown }, modelId: string): boolean {
  return matchValueTargetsModel(rule.match, modelId.trim().toLowerCase());
}

/** Builds the typed confirmation string for `vercel_ai_gateway_key_create`. */
export function aiGatewayKeyConfirmFor(name: string): string {
  return `ai-gateway-key:${name.trim()}`;
}

export interface PreflightInput {
  model?: string | undefined;
  query?: string | undefined;
  requireZdr?: boolean | undefined;
  requireAuditedZdr?: boolean | undefined;
  requireNoTraining?: boolean | undefined;
  includeRecentErrors?: boolean | undefined;
  limit?: number | undefined;
}

export async function runAiGatewayPreflight(
  input: PreflightInput,
  ctx: ToolContext,
  apiGetFn: <T>(
    ctx: ToolContext,
    path: string,
    query?: Record<string, string | number | undefined>,
  ) => Promise<T>,
) {
  const scopeArgs = scopeCliArgs(ctx.provider);
  const targetModel = input.model?.trim();
  const requireZdr = Boolean(input.requireZdr);
  const requireAuditedZdr = Boolean(input.requireAuditedZdr);
  const requireNoTraining = Boolean(input.requireNoTraining);
  const includeRecentErrors = input.includeRecentErrors !== false;
  const maxModels = input.limit ?? 15;

  const teamPromise = (async (): Promise<RawTeamEntry | null> => {
    try {
      if (ctx.provider.scope.teamId) {
        return await apiGetFn<RawTeamEntry>(
          ctx,
          `/v2/teams/${encodeURIComponent(ctx.provider.scope.teamId)}`,
        );
      }
      const listed = await apiGetFn<{ teams?: RawTeamEntry[] }>(ctx, "/v2/teams", { limit: 5 });
      return listed.teams?.[0] ?? null;
    } catch {
      return null;
    }
  })();

  const keysPromise = safeCliJson<{ apiKeys?: RawApiKeyEntry[] }>(ctx.cli, [
    "ai-gateway",
    "api-keys",
    "list",
    ...scopeArgs,
    "--state",
    "active",
    "--limit",
    "20",
    "--json",
  ]);
  const budgetsPromise = safeCliJson<{ budgets?: RawBudgetEntry[] }>(ctx.cli, [
    "ai-gateway",
    "budgets",
    "list",
    ...scopeArgs,
    "--json",
  ]);
  const rulesPromise = safeCliJson<{ rules?: RawRoutingRule[] }>(ctx.cli, [
    "ai-gateway",
    "rules",
    "list",
    ...scopeArgs,
    "--include-disabled",
    "--json",
  ]);
  const catalogQuery = targetModel ?? input.query?.trim();
  const modelsPromise =
    targetModel || input.query?.trim() || requireZdr || requireAuditedZdr || requireNoTraining
      ? safeCliJson<{ models?: RawCatalogModel[] }>(ctx.cli, [
          "ai-gateway",
          "models",
          "list",
          ...scopeArgs,
          ...(catalogQuery ? ["--query", catalogQuery] : []),
          "--json",
        ])
      : Promise.resolve(null);
  const endpointsPromise =
    targetModel && !targetModel.startsWith("vmc/")
      ? safeCliJson<{ id?: string; endpoints?: RawEndpointInfo[] }>(ctx.cli, [
          "ai-gateway",
          "models",
          "endpoints",
          targetModel,
          ...scopeArgs,
          "--json",
        ])
      : Promise.resolve(null);
  const recentErrorsPromise = includeRecentErrors
    ? safeCliJson<{ requests?: RawGatewayRequest[] }>(ctx.cli, [
        "ai-gateway",
        "requests",
        "list",
        ...scopeArgs,
        "--since",
        "24h",
        "--status",
        "401",
        "--status",
        "402",
        "--status",
        "403",
        "--status",
        "429",
        "--limit",
        "10",
        ...(targetModel ? ["--model", targetModel] : []),
        "--json",
      ])
    : Promise.resolve(null);

  const [team, keysRes, budgetsRes, rulesRes, modelsRes, endpointsRes, recentErrorsRes] =
    await Promise.all([
      teamPromise,
      keysPromise,
      budgetsPromise,
      rulesPromise,
      modelsPromise,
      endpointsPromise,
      recentErrorsPromise,
    ]);

  const plan = team?.billing?.plan ?? null;
  const billingStatus = team?.billing?.status ?? null;
  const isHobbyOrFreeTier = plan === "hobby";

  const warnings: string[] = [];
  const blockingReasons: string[] = [];

  if (isHobbyOrFreeTier) {
    warnings.push(
      "Team is on the Hobby/free plan: free AI Gateway credits require a verified payment method on file (otherwise requests return `403 customer_verification_required`) and only cover a designated subset of free-tier models until paid credits are purchased.",
    );
  }

  // Strip partialKey and owner identifiers so zero key bytes ever enter agent context.
  const activeKeys = (keysRes?.apiKeys ?? []).map((k) => ({
    id: k.id ?? "",
    name: k.name ?? "",
    purpose: k.purpose ?? "ai-gateway",
    projectId: k.projectId ?? null,
    expiresAt: k.expiresAt ?? null,
    activeAt: k.activeAt ?? null,
    createdAt: k.createdAt ?? null,
    leaked: Boolean(k.leakedAt),
  }));
  if (activeKeys.some((k) => k.leaked)) {
    warnings.push(
      "One or more active AI Gateway API keys are flagged as leaked; revoke and rotate them.",
    );
  }

  const budgets = (budgetsRes?.budgets ?? []).map((b) => {
    const cap =
      typeof b.amount === "number" ? b.amount : typeof b.limit === "number" ? b.limit : null;
    const spent =
      typeof b.spent === "number" ? b.spent : typeof b.usage === "number" ? b.usage : null;
    const exhausted = cap !== null && spent !== null && spent >= cap;
    return {
      id: b.id ?? null,
      scope: b.scopeType ?? b.scope ?? null,
      target: b.scopeName ?? b.scopeId ?? null,
      amountUsd: cap,
      spentUsd: spent,
      refreshPeriod: b.refreshPeriod ?? null,
      exhausted,
    };
  });
  for (const b of budgets) {
    if (b.exhausted) {
      blockingReasons.push(
        `AI Gateway budget (${b.scope ?? "unknown"}${b.target ? `:${b.target}` : ""}) is exhausted (${String(b.spentUsd)}/${String(b.amountUsd)} USD) and will reject requests with 402 quota_for_entity_exceeded.`,
      );
    }
  }

  const rules = (rulesRes?.rules ?? []).map((r) => ({
    id: r.id ?? "",
    type: r.type ?? "unknown",
    enabled: r.enabled !== false,
    shadowedBy: r.shadowedBy ?? null,
    description: r.description ?? null,
    match: r.match ?? null,
    action: r.action ?? null,
  }));

  let modelEvaluation: Record<string, unknown> | undefined;
  if (targetModel) {
    const catalogHit = (modelsRes?.models ?? []).find(
      (m) => (m.id ?? "").toLowerCase() === targetModel.toLowerCase(),
    );
    const endpoints = endpointsRes?.endpoints ?? [];
    const found = Boolean(catalogHit) || endpoints.length > 0;
    const zdr =
      catalogHit?.zdr ??
      (endpoints.length > 0
        ? endpoints.every((e) => e.has_zdr)
          ? "all"
          : endpoints.some((e) => e.has_zdr)
            ? "some"
            : "none"
        : "unknown");
    const auditedZdr =
      catalogHit?.audited_zdr ??
      (endpoints.length > 0
        ? endpoints.every((e) => e.has_audited_zdr)
          ? "all"
          : endpoints.some((e) => e.has_audited_zdr)
            ? "some"
            : "none"
        : "unknown");
    const noTraining =
      catalogHit?.no_training ??
      (endpoints.length > 0
        ? endpoints.every((e) => e.has_no_training)
          ? "all"
          : endpoints.some((e) => e.has_no_training)
            ? "some"
            : "none"
        : "unknown");

    const zdrProviders = endpoints
      .filter((e) => e.has_zdr)
      .map((e) => e.provider_name ?? "unknown");
    const nonZdrProviders = endpoints
      .filter((e) => !e.has_zdr)
      .map((e) => e.provider_name ?? "unknown");
    const auditedZdrProviders = endpoints
      .filter((e) => e.has_audited_zdr)
      .map((e) => e.provider_name ?? "unknown");

    const matchingRules = rules.filter(
      (r) => r.enabled && !r.shadowedBy && ruleTargetsModel(r, targetModel),
    );
    const denyRules = matchingRules.filter((r) => r.type === "deny");

    if (!found) {
      blockingReasons.push(
        `Model "${targetModel}" was not found in the live Vercel AI Gateway catalog.`,
      );
    }
    if (denyRules.length > 0) {
      blockingReasons.push(
        `Team routing rule(s) (${denyRules.map((r) => r.id).join(", ")}) explicitly deny "${targetModel}".`,
      );
    }
    if (requireZdr) {
      if (zdr === "none") {
        blockingReasons.push(
          `Model "${targetModel}" has no ZDR-compliant provider endpoints (zdr="none").`,
        );
      } else if (zdr === "some") {
        warnings.push(
          `Model "${targetModel}" has partial ZDR coverage (zdr="some"): ZDR providers=[${zdrProviders.join(", ")}], non-ZDR providers=[${nonZdrProviders.join(", ")}]. Pass \`providerOptions.gateway.zeroDataRetention: true\` (or enable team ZDR) so non-ZDR providers are excluded.`,
        );
      }
    }
    if (requireAuditedZdr && auditedZdr === "none") {
      blockingReasons.push(
        `Model "${targetModel}" has no Audited-ZDR provider endpoints (audited_zdr="none").`,
      );
    }
    if (requireNoTraining && noTraining === "none") {
      blockingReasons.push(
        `Model "${targetModel}" has no no-prompt-training provider endpoints (no_training="none").`,
      );
    }
    if (catalogHit?.deprecated_at) {
      warnings.push(
        `Model "${targetModel}" is marked deprecated (deprecated_at=${String(catalogHit.deprecated_at)}).`,
      );
    }

    modelEvaluation = {
      id: catalogHit?.id ?? targetModel,
      found,
      name: catalogHit?.name ?? null,
      type: catalogHit?.type ?? null,
      contextWindow: catalogHit?.context_window ?? null,
      maxTokens: catalogHit?.max_tokens ?? null,
      zdr,
      auditedZdr,
      noTraining,
      zdrProviders,
      nonZdrProviders,
      auditedZdrProviders,
      tags: catalogHit?.tags ?? [],
      pricing: catalogHit?.pricing
        ? { input: catalogHit.pricing.input ?? null, output: catalogHit.pricing.output ?? null }
        : null,
      deprecatedAt: catalogHit?.deprecated_at ?? null,
      matchingRules: matchingRules.map((r) => ({
        id: r.id,
        type: r.type,
        description: r.description,
      })),
      endpoints: endpoints.map((e) => ({
        provider: e.provider_name ?? "unknown",
        hasZdr: Boolean(e.has_zdr),
        hasAuditedZdr: Boolean(e.has_audited_zdr),
        hasNoTraining: Boolean(e.has_no_training),
        uptimeLast1h: e.uptime_last_1h ?? null,
        latencyP50Ms: e.latency_last_1h?.p50 ?? null,
        promptPrice: e.pricing?.prompt ?? null,
        completionPrice: e.pricing?.completion ?? null,
      })),
    };
  }

  let matchingModels: Array<Record<string, unknown>> | undefined;
  if (!targetModel && modelsRes?.models) {
    matchingModels = modelsRes.models
      .filter((m) => {
        if (requireZdr && m.zdr !== "all" && m.zdr !== "some") return false;
        if (requireAuditedZdr && m.audited_zdr !== "all" && m.audited_zdr !== "some") return false;
        if (requireNoTraining && m.no_training !== "all" && m.no_training !== "some") return false;
        return true;
      })
      .slice(0, maxModels)
      .map((m) => ({
        id: m.id ?? "",
        name: m.name ?? null,
        type: m.type ?? null,
        contextWindow: m.context_window ?? null,
        maxTokens: m.max_tokens ?? null,
        zdr: m.zdr ?? "unknown",
        auditedZdr: m.audited_zdr ?? "unknown",
        noTraining: m.no_training ?? "unknown",
        tags: m.tags ?? [],
        inputPrice: m.pricing?.input ?? null,
        outputPrice: m.pricing?.output ?? null,
      }));
  }

  let recentErrors:
    | {
        totalShown: number;
        byStatus: Record<string, number>;
        samples: Array<{
          timestamp: string | null;
          model: string | null;
          provider: string | null;
          httpStatus: number | null;
          authMethod: string | null;
          spendAttribution: string | null;
        }>;
        diagnosis: string[];
      }
    | undefined;

  if (includeRecentErrors && recentErrorsRes?.requests) {
    const reqs = recentErrorsRes.requests;
    const byStatus: Record<string, number> = {};
    for (const r of reqs) {
      const code = String(r.httpStatus ?? "unknown");
      byStatus[code] = (byStatus[code] ?? 0) + 1;
    }
    const diagnosis: string[] = [];
    if ((byStatus["403"] ?? 0) > 0) {
      diagnosis.push(
        "Recent HTTP 403 responses detected: on Vercel AI Gateway, 403 occurs even when free credits are positive if (1) the team lacks a verified payment method (`customer_verification_required`), (2) the requested model is outside the free-tier model subset and requires paid credits or BYOK, or (3) team ZDR / provider / model allowlist settings block the selected provider.",
      );
    }
    if ((byStatus["402"] ?? 0) > 0) {
      diagnosis.push(
        "Recent HTTP 402 responses detected: either AI Gateway credit balance is depleted (`insufficient_funds`) or a stacked team/project/user/api-key budget cap was reached (`quota_for_entity_exceeded`).",
      );
    }
    if ((byStatus["401"] ?? 0) > 0) {
      diagnosis.push(
        "Recent HTTP 401 responses detected: check that `AI_GATEWAY_API_KEY` (or `VERCEL_OIDC_TOKEN`) is active, unexpired, and unrevoked.",
      );
    }
    if ((byStatus["429"] ?? 0) > 0) {
      diagnosis.push(
        "Recent HTTP 429 responses detected: free-tier per-model rate limits are lower than paid-credit limits; honor `retry-after` or purchase paid credits to move to paid-tier rate limits.",
      );
    }
    recentErrors = {
      totalShown: reqs.length,
      byStatus,
      samples: reqs.slice(0, 5).map((r) => ({
        timestamp: r.timestamp ?? null,
        model: r.aiModel ?? null,
        provider: r.aiProvider ?? null,
        httpStatus: r.httpStatus ?? null,
        authMethod: r.authMethod ?? null,
        spendAttribution: r.spendAttribution ?? null,
      })),
      diagnosis,
    };
  }

  return {
    eligible: blockingReasons.length === 0,
    blockingReasons,
    warnings,
    team: team
      ? {
          plan,
          billingStatus,
          isHobbyOrFreeTier,
          hasTrial: Boolean(team.billing?.trial),
        }
      : null,
    activeKeysCount: activeKeys.length,
    activeKeys,
    budgets,
    activeRulesCount: rules.filter((r) => r.enabled).length,
    rules,
    ...(modelEvaluation ? { model: modelEvaluation } : {}),
    ...(matchingModels ? { matchingModels } : {}),
    ...(recentErrors ? { recentErrors } : {}),
  };
}

export interface CreateAiGatewayKeyInput {
  name: string;
  expiration: AiGatewayExpiration;
  amount?: number | undefined;
  refreshPeriod?: AiGatewayRefreshPeriod | undefined;
  includeByok?: boolean | undefined;
  alertThresholds?: readonly number[] | undefined;
  tokenPass?: boolean | undefined;
  zdrExempt?: boolean | undefined;
  envFile?:
    | {
        path: string;
        envKey?: string | undefined;
      }
    | undefined;
  bitwardenSave?:
    | {
        name: string;
        username?: string | undefined;
        folderId?: string | undefined;
        organizationId?: string | undefined;
      }
    | undefined;
  confirm: string;
}

export interface CreateAiGatewayKeyOptions {
  env?: NodeJS.ProcessEnv | undefined;
  allowedRoots?: string[] | undefined;
  saveToBitwarden?:
    | ((
        input: {
          name: string;
          password: string;
          username?: string | undefined;
          uris?: readonly string[] | undefined;
          folderId?: string | undefined;
          organizationId?: string | undefined;
        },
        session: string,
      ) => Promise<{
        id: string;
        name: string;
        folderId: string | null;
        organizationId: string | null;
      }>)
    | undefined;
}

/**
 * Blindly creates a Vercel AI Gateway API key and delivers the one-time secret straight into a
 * `0o600` `.env` file and/or an unlocked Bitwarden login item without ever returning key bytes.
 */
export async function createAiGatewayKeyBlind(
  input: CreateAiGatewayKeyInput,
  ctx: Pick<ToolContext, "cli" | "provider">,
  options: CreateAiGatewayKeyOptions = {},
): Promise<{
  keyId: string | null;
  name: string;
  expiration: AiGatewayExpiration;
  expiresAt: number | null;
  amount: number | null;
  refreshPeriod: AiGatewayRefreshPeriod | null;
  tokenPass: boolean;
  zdrExempt: boolean;
  deliveredTo: {
    envFile?: { path: string; envKey: string; updatedCount: number; createdCount: number };
    bitwarden?: {
      id: string;
      name: string;
      folderId: string | null;
      organizationId: string | null;
    };
  };
}> {
  const cleanName = input.name.trim();
  if (!cleanName) {
    throw new ToolError("Key `name` must not be empty.");
  }
  const expectedConfirm = aiGatewayKeyConfirmFor(cleanName);
  if (input.confirm !== expectedConfirm) {
    throw new ToolError(
      `Confirmation mismatch. Re-run with confirm="${expectedConfirm}" only after explicit user approval.`,
    );
  }

  if (!input.envFile && !input.bitwardenSave) {
    throw new ToolError(
      "Blind secret delivery requires at least one destination (`envFile` and/or `bitwardenSave`) so the newly minted API key is never discarded or printed to agent output.",
    );
  }

  if (input.amount === undefined) {
    if (
      input.refreshPeriod !== undefined ||
      input.includeByok ||
      (input.alertThresholds && input.alertThresholds.length > 0)
    ) {
      throw new ToolError(
        "`refreshPeriod`, `includeByok`, and `alertThresholds` require `amount` (quota limit in USD) to be set.",
      );
    }
  }

  const dedupedThresholds = input.alertThresholds ? [...new Set(input.alertThresholds)] : [];
  for (const t of dedupedThresholds) {
    if (!ALLOWED_ALERT_THRESHOLDS.has(t)) {
      throw new ToolError(
        `Invalid alert threshold "${String(t)}": Vercel AI Gateway supports only 50, 75, and 100.`,
      );
    }
  }

  const env = options.env ?? process.env;
  const allowedRoots = options.allowedRoots ?? ctx.provider.scope.allowedRoots;
  const targetEnvKey = input.envFile?.envKey?.trim() || "AI_GATEWAY_API_KEY";

  // Pre-validate all delivery destinations BEFORE minting a key on Vercel.
  if (input.envFile) {
    assertBlindEnvFilePath(input.envFile.path, allowedRoots, "vercel", env);
  }
  let bwSession: string | undefined;
  if (input.bitwardenSave) {
    bwSession = resolveBitwardenSessionToken(env);
    if (!options.saveToBitwarden) {
      resolveBwBinary(env);
    }
  }

  const cliArgs = [
    "ai-gateway",
    "api-keys",
    "create",
    ...scopeCliArgs(ctx.provider),
    "--name",
    cleanName,
    "--expiration",
    input.expiration,
  ];
  if (input.amount !== undefined) {
    cliArgs.push("--amount", String(input.amount));
    if (input.refreshPeriod) {
      cliArgs.push("--refresh-period", input.refreshPeriod);
    }
    if (input.includeByok) {
      cliArgs.push("--include-byok");
    }
    if (dedupedThresholds.length > 0) {
      cliArgs.push("--alert-thresholds", dedupedThresholds.sort((x, y) => x - y).join(","));
    }
  }
  if (input.tokenPass) cliArgs.push("--token-pass");
  if (input.zdrExempt) cliArgs.push("--zdr-exempt");

  let rawStdout: string;
  try {
    rawStdout = await ctx.cli(cliArgs, { parse: "text" });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ToolError(`Failed to create Vercel AI Gateway API key: ${redact(msg)}`);
  }

  const firstLine =
    rawStdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  if (!firstLine || /\s/.test(firstLine) || firstLine.startsWith("{") || firstLine.length < 16) {
    throw new ToolError(
      "Vercel CLI did not return a valid AI Gateway API key token on stdout; check the Vercel AI Gateway API keys dashboard before retrying.",
    );
  }

  const secretKey = firstLine;
  try {
    const deliveredTo: {
      envFile?: { path: string; envKey: string; updatedCount: number; createdCount: number };
      bitwarden?: {
        id: string;
        name: string;
        folderId: string | null;
        organizationId: string | null;
      };
    } = {};

    if (input.envFile) {
      const written = writeBlindEnvUpdates(
        input.envFile.path,
        new Map([[targetEnvKey, secretKey]]),
        allowedRoots,
        "vercel",
        env,
      );
      deliveredTo.envFile = {
        path: written.path,
        envKey: targetEnvKey,
        updatedCount: written.updatedCount,
        createdCount: written.createdCount,
      };
    }

    if (input.bitwardenSave && bwSession) {
      const saved = options.saveToBitwarden
        ? await options.saveToBitwarden(
            {
              name: input.bitwardenSave.name,
              password: secretKey,
              username: input.bitwardenSave.username,
              uris: ["https://ai-gateway.vercel.sh"],
              folderId: input.bitwardenSave.folderId,
              organizationId: input.bitwardenSave.organizationId,
            },
            bwSession,
          )
        : await createBitwardenLoginInMemory(
            {
              name: input.bitwardenSave.name,
              password: secretKey,
              username: input.bitwardenSave.username,
              uris: ["https://ai-gateway.vercel.sh"],
              folderId: input.bitwardenSave.folderId,
              organizationId: input.bitwardenSave.organizationId,
            },
            bwSession,
            env,
          );
      deliveredTo.bitwarden = saved;
    }

    const listed = await safeCliJson<{ apiKeys?: RawApiKeyEntry[] }>(ctx.cli, [
      "ai-gateway",
      "api-keys",
      "list",
      ...scopeCliArgs(ctx.provider),
      "--query",
      cleanName,
      "--state",
      "active",
      "--sort",
      "createdAt:desc",
      "--limit",
      "5",
      "--json",
    ]);
    const matched = (listed?.apiKeys ?? []).find((k) => k.name === cleanName);

    return {
      keyId: matched?.id ?? null,
      name: cleanName,
      expiration: input.expiration,
      expiresAt: matched?.expiresAt ?? null,
      amount: input.amount ?? null,
      refreshPeriod: input.amount !== undefined ? (input.refreshPeriod ?? "none") : null,
      tokenPass: Boolean(input.tokenPass),
      zdrExempt: Boolean(input.zdrExempt),
      deliveredTo,
    };
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ToolError(maskSecretsInText(rawMsg, [secretKey]));
  }
}
