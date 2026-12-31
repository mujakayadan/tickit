import {
  AI_GATEWAY_EXPIRATIONS,
  AI_GATEWAY_REFRESH_PERIODS,
  createAiGatewayKeyBlind,
  runAiGatewayPreflight,
} from "./ai-gateway.ts";
import {
  addDomain,
  buyDomain,
  checkDomainAvailability,
  createDnsRecord,
  DNS_RECORD_TYPES,
  deleteDnsRecord,
  domainBuyConfirmFor,
  listDnsRecords,
  updateDnsRecord,
  verifyDomain,
} from "./domains.ts";
import { assertBlindEnvFilePath } from "./lib/core/blind-secrets.ts";
import { absPath } from "./lib/core/paths.ts";
import {
  bool,
  dict,
  int,
  list,
  obj,
  oneOf,
  PATTERNS,
  pick,
  str,
  ToolError,
  tool,
} from "./lib/core/schema-helpers.ts";
import type {
  JsonObject,
  Provider,
  ProviderConfig,
  ShellRule,
  ToolContext,
} from "./lib/core/types.ts";

const project = str("Project id or name.", { pattern: "^[A-Za-z0-9_.-]{1,100}$" });
const deployment = str("Deployment id (dpl_…) or deployment hostname.", {
  pattern: "^(dpl_[A-Za-z0-9]{6,64}|[A-Za-z0-9][A-Za-z0-9.-]{0,252})$",
});
const domain = str("Domain name (e.g. example.com).", {
  minLength: 3,
  maxLength: 253,
  pattern: PATTERNS.hostname,
});
const dnsRecordId = str("Vercel DNS record id (rec_…).", {
  pattern: "^rec_[A-Za-z0-9]{6,64}$",
});
const dnsRecordName = str(
  "Relative record name ('@' or '' for apex, or subdomain like 'api', '_dmarc', '*.preview').",
  { maxLength: 253 },
);
const dnsTtl = int("TTL in seconds (60..2147483647).", {
  minimum: 60,
  maximum: 2147483647,
});
const dnsSrv = obj(
  {
    priority: int("SRV priority (0..65535).", { minimum: 0, maximum: 65535 }),
    weight: int("SRV weight (0..65535).", { minimum: 0, maximum: 65535 }),
    port: int("SRV port (0..65535).", { minimum: 0, maximum: 65535 }),
    target: str("SRV target hostname.", { minLength: 1, maxLength: 253 }),
  },
  ["priority", "weight", "port", "target"],
);
const dnsHttps = obj(
  {
    priority: int("HTTPS service priority (0..65535).", { minimum: 0, maximum: 65535 }),
    target: str("HTTPS target hostname ('.' for alias mode).", { minLength: 1, maxLength: 253 }),
    params: str("Optional service parameters (e.g. 'alpn=h2,h3').", { maxLength: 500 }),
  },
  ["priority", "target"],
);
const limit = (def = 20) => int("Maximum results.", { minimum: 1, maximum: 100, default: def });

// Endpoints that return decrypted secret values or credential material.
const SECRET_PATHS =
  /\/env\/[^/]+$|decrypt|\/secrets?\b|\/tokens?\/[^/]+$|\/api-keys(?:\b|\/)|\/integrations\/.*\/token/i;

type Query = Record<string, string | number | undefined>;

interface Deployment {
  uid?: string;
  id?: string;
  url?: string;
  name?: string;
  state?: string;
  readyState?: string;
  target?: string | null;
  created?: number;
  createdAt?: number;
  creator?: { username?: string };
  meta?: { githubCommitRef?: string; githubCommitSha?: string; githubCommitMessage?: string };
  inspectorUrl?: string;
  alias?: string[];
  errorCode?: string;
  errorMessage?: string;
  regions?: string[];
}

interface Project extends JsonObject {
  link?: JsonObject;
  targets?: { production?: Deployment };
}

interface BuildEvent {
  type?: string;
  level?: string;
  text?: string;
  payload?: { text?: string };
}

function withTeam(query: Query, pcfg: ProviderConfig): Query {
  const q = { ...query };
  if (pcfg.scope.teamId) q.teamId = pcfg.scope.teamId;
  return q;
}

function apiGet<T>(ctx: ToolContext, path: string, query: Query = {}): Promise<T> {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(withTeam(query, ctx.provider))) {
    if (v !== undefined && v !== "") params.set(k, String(v));
  }
  const qs = params.toString();
  return ctx.cli<T>(["api", qs ? `${path}?${qs}` : path, "--raw"], { parse: "json" });
}

function teamScope(_args: unknown, pcfg: ProviderConfig): string | undefined {
  const allowed = pcfg.scope.allowedTeams ?? [];
  if (!allowed.length) return undefined;
  const teamId = pcfg.scope.teamId;
  if (!teamId) return "providers.vercel.scope.teamId must be set when allowedTeams is configured";
  if (!allowed.includes(teamId)) {
    return `team "${teamId}" is not in providers.vercel.scope.allowedTeams`;
  }
  return undefined;
}

const compactDeployment = (d: Deployment) => ({
  id: d.uid ?? d.id,
  url: d.url,
  name: d.name,
  state: d.state ?? d.readyState,
  target: d.target ?? "preview",
  created: d.created ?? d.createdAt,
  creator: d.creator?.username,
  branch: d.meta?.githubCommitRef,
  commit: d.meta?.githubCommitSha?.slice(0, 12),
  commitMessage: d.meta?.githubCommitMessage?.split("\n")[0],
  inspectorUrl: d.inspectorUrl,
});

const tools = [
  tool({
    name: "vercel_whoami",
    title: "Current Vercel identity",
    tier: "read",
    description: "Username for this tier's Vercel CLI credentials.",
    run: async (_a, { cli }) => (await cli(["whoami"], { parse: "text" })).trim(),
  }),
  tool({
    name: "vercel_project_list",
    title: "List projects",
    tier: "read",
    description: "Projects in the configured scope with framework and last update.",
    input: obj({ search: str("Filter by name.", { maxLength: 100 }), limit: limit(50) }),
    scope: teamScope,
    run: async (a, ctx) => {
      const res = await apiGet<{ projects?: Project[] }>(ctx, "/v10/projects", {
        search: a.search,
        limit: a.limit,
      });
      return (res.projects ?? []).map((p) => ({
        ...pick(p, ["id", "name", "framework", "nodeVersion", "updatedAt"]),
        productionUrl: p.targets?.production?.url,
      }));
    },
  }),
  tool({
    name: "vercel_project_get",
    title: "Get project",
    tier: "read",
    description: "Project settings: framework, build/output commands, git link, production target.",
    input: obj({ project }, ["project"]),
    scope: teamScope,
    run: async (a, ctx) => {
      const p = await apiGet<Project>(ctx, `/v9/projects/${encodeURIComponent(a.project)}`);
      return {
        ...pick(p, [
          "id",
          "name",
          "framework",
          "buildCommand",
          "installCommand",
          "outputDirectory",
          "rootDirectory",
          "nodeVersion",
          "updatedAt",
        ]),
        link: p.link && pick(p.link, ["type", "org", "repo", "productionBranch"]),
        production: p.targets?.production && compactDeployment(p.targets.production),
      };
    },
  }),
  tool({
    name: "vercel_deployment_list",
    title: "List deployments",
    tier: "read",
    description: "Recent deployments, filterable by project, target and state.",
    input: obj({
      project,
      target: oneOf(["production", "preview"], "Deployment target."),
      state: oneOf(
        ["BUILDING", "ERROR", "INITIALIZING", "QUEUED", "READY", "CANCELED"],
        "Deployment state.",
      ),
      limit: limit(),
    }),
    scope: teamScope,
    run: async (a, ctx) => {
      const res = await apiGet<{ deployments?: Deployment[] }>(ctx, "/v6/deployments", {
        projectId: a.project,
        target: a.target,
        state: a.state,
        limit: a.limit,
      });
      return (res.deployments ?? []).map(compactDeployment);
    },
  }),
  tool({
    name: "vercel_deployment_get",
    title: "Get deployment",
    tier: "read",
    description: "Deployment status, target, git metadata, aliases and error details.",
    input: obj({ deployment }, ["deployment"]),
    scope: teamScope,
    run: async (a, ctx) => {
      const d = await apiGet<Deployment>(
        ctx,
        `/v13/deployments/${encodeURIComponent(a.deployment)}`,
      );
      return {
        ...compactDeployment(d),
        alias: d.alias,
        errorCode: d.errorCode,
        errorMessage: d.errorMessage,
        regions: d.regions,
      };
    },
  }),
  tool({
    name: "vercel_deployment_build_logs",
    title: "Deployment build logs",
    tier: "read",
    description:
      "Most recent build log lines for a deployment (newest last). Use to triage failed builds.",
    input: obj(
      {
        deployment,
        limit: int("Number of log events.", { minimum: 10, maximum: 2000, default: 300 }),
        errorsOnly: bool("Only stderr/error events.", false),
      },
      ["deployment"],
    ),
    scope: teamScope,
    run: async (a, ctx) => {
      const events = await apiGet<unknown>(
        ctx,
        `/v3/deployments/${encodeURIComponent(a.deployment)}/events`,
        { limit: a.limit, direction: "backward", builds: 1 },
      );
      return (Array.isArray(events) ? (events as BuildEvent[]) : [])
        .filter((e) => !a.errorsOnly || e.type === "stderr" || e.level === "error")
        .reverse()
        .map((e) => `${e.type ?? ""} ${e.payload?.text ?? e.text ?? ""}`.trim())
        .join("\n");
    },
  }),
  tool({
    name: "vercel_env_list",
    title: "List environment variable names",
    tier: "read",
    description: "Environment variable NAMES and targets for a project. Values are never returned.",
    input: obj({ project }, ["project"]),
    scope: teamScope,
    run: async (a, ctx) => {
      const res = await apiGet<{ envs?: JsonObject[] }>(
        ctx,
        `/v10/projects/${encodeURIComponent(a.project)}/env`,
      );
      return (res.envs ?? []).map((e) =>
        pick(e, ["key", "type", "target", "gitBranch", "updatedAt"]),
      );
    },
  }),
  tool({
    name: "vercel_domain_list",
    title: "List domains",
    tier: "read",
    description: "Domains in the configured scope with verification and renewal state.",
    input: obj({ limit: limit(50) }),
    scope: teamScope,
    run: async (a, ctx) => {
      const res = await apiGet<{ domains?: JsonObject[] }>(ctx, "/v5/domains", { limit: a.limit });
      return (res.domains ?? []).map((d) =>
        pick(d, ["name", "verified", "serviceType", "expiresAt", "renew", "createdAt"]),
      );
    },
  }),
  tool({
    name: "vercel_domain_availability",
    title: "Check domain availability and pricing",
    tier: "read",
    description:
      "Check registrar availability and USD registration/renewal pricing for 1 to 50 exact domain names via Vercel's public Registrar Search API (no Vercel login required).",
    input: obj(
      {
        domains: list(domain, "Exact domain names to check (1 to 50 items).", {
          minItems: 1,
          maxItems: 50,
        }),
      },
      ["domains"],
    ),
    run: (a) => checkDomainAvailability(a.domains),
  }),
  tool({
    name: "vercel_domain_verify",
    title: "Verify domain DNS configuration",
    tier: "read",
    description:
      "Check a domain's DNS and ownership verification status on Vercel (`vercel domains verify --json`), returning structured mismatch details when unverified.",
    input: obj(
      {
        domain,
        project,
        strict: bool("Check DNS for the exact domain only without parent-zone fallback.", false),
      },
      ["domain"],
    ),
    scope: teamScope,
    run: (a, ctx) => verifyDomain(a, ctx),
  }),
  tool({
    name: "vercel_dns_records",
    title: "List DNS records",
    tier: "read",
    description:
      "DNS records for a Vercel-managed domain, optionally filtered by record type or name.",
    input: obj(
      {
        domain,
        type: oneOf(DNS_RECORD_TYPES, "Optional DNS record type filter."),
        name: dnsRecordName,
        limit: limit(100),
        since: int("Optional pagination timestamp (records created after ms epoch).", {
          minimum: 0,
        }),
        until: int("Optional pagination timestamp (records created before ms epoch).", {
          minimum: 0,
        }),
      },
      ["domain"],
    ),
    scope: teamScope,
    run: (a, ctx) => listDnsRecords(a, ctx, apiGet),
  }),
  tool({
    name: "vercel_api_get",
    title: "Vercel REST GET",
    tier: "read",
    description:
      "Read-only Vercel REST call (GET only) for endpoints without a dedicated tool, e.g. '/v1/projects/{id}/crons'.",
    input: obj(
      {
        path: str("REST path starting with /vN/.", {
          pattern: "^/v[0-9]+/[A-Za-z0-9_.\\-/]{1,300}$",
        }),
        query: dict("Query parameters."),
      },
      ["path"],
    ),
    scope: teamScope,
    run: (a, ctx) => {
      if (a.path.includes("..")) throw new ToolError("path must not contain '..'");
      const query = a.query ?? {};
      if (SECRET_PATHS.test(a.path) || Object.keys(query).some((k) => /decrypt/i.test(k))) {
        throw new ToolError(
          "This endpoint can expose secret values and is blocked by policy. Use vercel_env_list for names only.",
        );
      }
      return apiGet(ctx, a.path, query);
    },
  }),
  tool({
    name: "vercel_ai_gateway_preflight",
    title: "AI Gateway eligibility and ZDR preflight",
    tier: "read",
    description:
      "Read-only Vercel AI Gateway preflight: inspects team billing plan and free-tier constraints (`403 customer_verification_required` payment verification and free-tier model limits), active API key metadata (zero key material), spend budgets, team routing/deny rules, optional target `model` Zero Data Retention (`zdr`, `audited_zdr`, `no_training`) provider endpoint eligibility, and recent 4xx gateway failures.",
    input: obj({
      model: str(
        "Optional model slug (`creator/model`, e.g. 'openai/gpt-4o-mini', or 'vmc/<slug>') to check eligibility and provider endpoints.",
        {
          pattern: "^[a-z0-9][a-z0-9-]*/[A-Za-z0-9][A-Za-z0-9._:-]{0,120}$",
        },
      ),
      query: str(
        "Optional search filter when browsing eligible models without an exact model slug.",
        {
          minLength: 1,
          maxLength: 100,
        },
      ),
      requireZdr: bool("Require Zero Data Retention (ZDR) provider endpoint support.", false),
      requireAuditedZdr: bool("Require third-party Audited ZDR provider endpoint support.", false),
      requireNoTraining: bool("Require no-prompt-training provider guarantees.", false),
      includeRecentErrors: bool(
        "Inspect recent 401/402/403/429 AI Gateway request failures from the last 24h.",
        true,
      ),
      limit: int("Maximum matching catalog models when browsing without `model`.", {
        minimum: 1,
        maximum: 50,
        default: 15,
      }),
    }),
    scope: teamScope,
    run: (a, ctx) => runAiGatewayPreflight(a, ctx, apiGet),
  }),

  tool({
    name: "vercel_redeploy_preview",
    title: "Redeploy to preview",
    tier: "write",
    description:
      "Rebuild an existing deployment into the PREVIEW target. Does not wait for completion.",
    input: obj({ deployment }, ["deployment"]),
    scope: teamScope,
    summarize: (a) => `redeploy ${a.deployment} → preview`,
    run: (a, { cli }) =>
      cli(["redeploy", a.deployment, "--target", "preview", "--no-wait"], { parse: "text" }),
  }),
  tool({
    name: "vercel_ai_gateway_key_create",
    title: "Create AI Gateway API key with blind delivery",
    tier: "write",
    description:
      'Blindly mint a Vercel AI Gateway API key (`vercel ai-gateway api-keys create`) and deliver the one-time secret straight into a `0o600` `.env` file (`envFile`) and/or an unlocked Bitwarden login item (`bitwardenSave`). Never returns raw key material or key length. Requires explicit user approval, at least one blind delivery destination, and typed confirm matching "ai-gateway-key:<name>".',
    input: obj(
      {
        name: str("Human-readable name for the new AI Gateway API key.", {
          pattern: "^[A-Za-z0-9][A-Za-z0-9._ -]{0,127}$",
        }),
        expiration: oneOf(
          AI_GATEWAY_EXPIRATIONS,
          "How long the key remains valid ('none' never expires; ask the user when unspecified).",
        ),
        amount: int("Optional spend budget limit in USD (minimum 1).", {
          minimum: 1,
          maximum: 1_000_000,
        }),
        refreshPeriod: oneOf(
          AI_GATEWAY_REFRESH_PERIODS,
          "Optional budget reset cadence (requires `amount`).",
        ),
        includeByok: bool("Also count BYOK provider usage toward `amount`.", false),
        alertThresholds: list(
          int("Spend alert percentage (50, 75, or 100).", { minimum: 50, maximum: 100 }),
          "Optional spend alert thresholds (subset of 50, 75, 100; requires `amount`).",
          { minItems: 1, maxItems: 3 },
        ),
        tokenPass: bool(
          "Scope the key exclusively to Vercel Token Pass credits and models.",
          false,
        ),
        zdrExempt: bool(
          "Exempt the key from the team's ZDR-only model restriction (team owners only).",
          false,
        ),
        envFile: obj(
          {
            path: absPath(
              "Absolute path to target .env file (.env, .env.<suffix>, or <name>.env) written at 0o600.",
            ),
            envKey: str("Environment variable name to write (defaults to AI_GATEWAY_API_KEY).", {
              pattern: "^[A-Za-z_][A-Za-z0-9_]{0,127}$",
              default: "AI_GATEWAY_API_KEY",
            }),
          },
          ["path"],
        ),
        bitwardenSave: obj(
          {
            name: str("Display name for the new Bitwarden login item.", {
              minLength: 1,
              maxLength: 200,
            }),
            username: str("Optional username or label on the Bitwarden login item.", {
              maxLength: 200,
            }),
            folderId: str("Optional Bitwarden folder UUID.", { pattern: PATTERNS.uuid }),
            organizationId: str("Optional Bitwarden organization UUID.", {
              pattern: PATTERNS.uuid,
            }),
          },
          ["name"],
        ),
        confirm: str(
          'Typed confirmation. Must equal "ai-gateway-key:<name>" after explicit user approval.',
          { minLength: 16, maxLength: 160 },
        ),
      },
      ["name", "expiration", "confirm"],
    ),
    scope: (a, pcfg) => {
      const teamErr = teamScope(a, pcfg);
      if (teamErr) return teamErr;
      if (a.envFile) {
        try {
          assertBlindEnvFilePath(a.envFile.path, pcfg.scope.allowedRoots, "vercel");
        } catch (err) {
          return (err as Error).message;
        }
      }
      return undefined;
    },
    summarize: (a) => {
      const targets = [
        a.envFile ? `${a.envFile.path} (${a.envFile.envKey ?? "AI_GATEWAY_API_KEY"})` : "",
        a.bitwardenSave ? `Bitwarden "${a.bitwardenSave.name}"` : "",
      ].filter(Boolean);
      const budget =
        a.amount !== undefined ? `, $${String(a.amount)}/${a.refreshPeriod ?? "none"}` : "";
      return `create AI Gateway key "${a.name}" (expires: ${a.expiration}${budget}) → ${targets.join(" + ") || "(missing target)"}`;
    },
    run: (a, ctx) => createAiGatewayKeyBlind(a, ctx),
  }),
  tool({
    name: "vercel_domain_add",
    title: "Add domain to team or project",
    tier: "write",
    description:
      "Attach an already-owned domain to the Vercel team (creating its DNS zone) or assign it to a specific project.",
    input: obj(
      {
        domain,
        project,
        redirect: domain,
        redirectStatusCode: oneOf(
          ["301", "302", "307", "308"],
          "HTTP status code when `redirect` is set (requires `project`).",
        ),
        force: bool(
          "Reassign the domain if currently attached to another project (use only when intended).",
          false,
        ),
      },
      ["domain"],
    ),
    scope: teamScope,
    summarize: (a) =>
      `add domain ${a.domain}${a.project ? ` → project ${a.project}` : " → team"}${a.redirect ? ` (redirect → ${a.redirect})` : ""}`,
    run: (a, ctx) => addDomain(a, ctx),
  }),
  tool({
    name: "vercel_dns_record_create",
    title: "Create DNS record",
    tier: "write",
    description:
      "Create a DNS record on a Vercel-managed domain. Pass '@' or '' as `name` for apex records.",
    input: obj(
      {
        domain,
        type: oneOf(DNS_RECORD_TYPES, "DNS record type."),
        name: dnsRecordName,
        value: str("Record value (required for A, AAAA, ALIAS, CAA, CNAME, MX, NS, and TXT).", {
          minLength: 1,
          maxLength: 4096,
        }),
        ttl: int("TTL in seconds (60..2147483647, default 60).", {
          minimum: 60,
          maximum: 2147483647,
          default: 60,
        }),
        mxPriority: int("MX priority (0..65535; required when type is MX).", {
          minimum: 0,
          maximum: 65535,
        }),
        srv: dnsSrv,
        https: dnsHttps,
        comment: str("Optional record comment.", { maxLength: 500 }),
      },
      ["domain", "type", "name"],
    ),
    scope: teamScope,
    summarize: (a) => {
      const label = a.name === "" || a.name === "@" ? a.domain : `${a.name}.${a.domain}`;
      const target =
        a.value ??
        (a.srv ? `${a.srv.priority} ${a.srv.weight} ${a.srv.port} ${a.srv.target}` : undefined) ??
        (a.https ? `${a.https.priority} ${a.https.target}` : "(structured)");
      return `${a.type} ${label} → ${target} (ttl ${a.ttl})`;
    },
    run: (a, ctx) => createDnsRecord(a, ctx),
  }),
  tool({
    name: "vercel_dns_record_update",
    title: "Update DNS record",
    tier: "write",
    description: "Update an existing Vercel DNS record by recordId.",
    input: obj(
      {
        recordId: dnsRecordId,
        name: dnsRecordName,
        type: oneOf(DNS_RECORD_TYPES, "Updated DNS record type."),
        value: str("Updated record value.", { minLength: 1, maxLength: 4096 }),
        ttl: dnsTtl,
        mxPriority: int("Updated MX priority (0..65535).", { minimum: 0, maximum: 65535 }),
        srv: dnsSrv,
        https: dnsHttps,
        comment: str("Updated comment (empty string clears comment).", { maxLength: 500 }),
      },
      ["recordId"],
    ),
    scope: teamScope,
    summarize: (a) => {
      const fields = (
        ["name", "type", "value", "ttl", "mxPriority", "srv", "https", "comment"] as const
      ).filter((k) => a[k] !== undefined);
      return `update DNS record ${a.recordId} (${fields.join(", ") || "no fields"})`;
    },
    run: (a, ctx) => updateDnsRecord(a, ctx),
  }),

  tool({
    name: "vercel_promote",
    title: "Promote to production",
    tier: "privileged",
    description: "Point production domains at an existing READY deployment.",
    input: obj({ deployment }, ["deployment"]),
    confirmHint: '"promote:<deployment>"',
    confirm: (a) => `promote:${a.deployment}`,
    scope: teamScope,
    summarize: (a) => `PRODUCTION ← ${a.deployment}`,
    run: (a, { cli }) =>
      cli(["promote", a.deployment, "--yes"], { parse: "text", timeoutMs: 240000 }),
  }),
  tool({
    name: "vercel_rollback",
    title: "Roll back production",
    tier: "privileged",
    description: "Instantly roll production back to a previous deployment.",
    input: obj({ deployment }, ["deployment"]),
    confirmHint: '"rollback:<deployment>"',
    confirm: (a) => `rollback:${a.deployment}`,
    scope: teamScope,
    summarize: (a) => `PRODUCTION rollback → ${a.deployment}`,
    run: (a, { cli }) =>
      cli(["rollback", a.deployment, "--yes"], { parse: "text", timeoutMs: 240000 }),
  }),
  tool({
    name: "vercel_dns_record_delete",
    title: "Delete DNS record",
    tier: "privileged",
    description: "Delete a DNS record from a Vercel-managed domain by domain and recordId.",
    input: obj({ domain, recordId: dnsRecordId }, ["domain", "recordId"]),
    confirmHint: '"<domain>/<recordId>"',
    confirm: (a) => `${a.domain.trim().toLowerCase().replace(/\.$/, "")}/${a.recordId}`,
    scope: teamScope,
    summarize: (a) => `delete DNS record ${a.recordId} on ${a.domain}`,
    run: (a, ctx) => deleteDnsRecord(a, ctx),
  }),
  tool({
    name: "vercel_domain_buy",
    title: "Purchase domain",
    tier: "privileged",
    description:
      "Purchase a domain via Vercel Registrar at the exact user-approved USD price (`vercel domains buy --amount <amount> --json`). Charges the account. Reads optional local registrant defaults from `providers.vercel.registrant` in `~/.ops/config.json`.",
    input: obj(
      {
        domain,
        amount: str(
          'Exact purchase price in USD approved by the user (e.g. "11.90"). Any price mismatch charges nothing.',
          { pattern: "^(?:0|[1-9][0-9]{0,5})(?:\\.[0-9]{1,2})?$" },
        ),
        autoRenew: bool("Whether to automatically renew the domain each term."),
        useBillingDetails: bool(
          "Fill email and street address from Vercel team billing info (default true).",
          true,
        ),
        firstName: str(
          "Registrant first name (defaults to providers.vercel.registrant.firstName).",
          {
            minLength: 1,
            maxLength: 100,
          },
        ),
        lastName: str("Registrant last name (defaults to providers.vercel.registrant.lastName).", {
          minLength: 1,
          maxLength: 100,
        }),
        phone: str(
          'Registrant phone with country code, e.g. "+15551234567" (defaults to providers.vercel.registrant.phone).',
          { pattern: "^\\+[0-9]{7,15}$" },
        ),
        email: str("Optional registrant email override.", { maxLength: 200 }),
        company: str("Optional registrant company name.", { maxLength: 200 }),
        address: str("Optional registrant street address override.", { maxLength: 200 }),
        city: str("Optional registrant city override.", { maxLength: 100 }),
        state: str("Optional registrant state or province override.", { maxLength: 100 }),
        zip: str("Optional registrant postal or ZIP code override.", { maxLength: 32 }),
        country: str('Optional 2-letter ISO country code override (e.g. "US").', {
          pattern: "^[A-Za-z]{2}$",
        }),
        noWait: bool("Return immediately with the order id once accepted.", false),
      },
      ["domain", "amount", "autoRenew"],
    ),
    confirmHint: '"buy:<domain>:<amount>"',
    confirm: (a) => domainBuyConfirmFor(a.domain, a.amount),
    scope: teamScope,
    summarize: (a) =>
      `BUY DOMAIN ${a.domain} for $${a.amount} USD (${a.autoRenew ? "auto-renew" : "no auto-renew"})`,
    run: (a, ctx) => buyDomain(a, ctx),
  }),
];

const vc = String.raw`\b(vercel|vc)(\.cmd|\.ps1)?\s+`;
const shellRules: ShellRule[] = [
  {
    id: "vercel-skip-permissions",
    decision: "deny",
    re: /--dangerously-skip-permissions\b/i,
    reason: "Skipping Vercel CLI confirmations is not allowed.",
  },
  {
    id: "vercel-project-rm",
    decision: "deny",
    re: new RegExp(`${vc}(project|projects)\\s+(rm|remove)\\b`, "i"),
    reason: "Deleting Vercel projects is not allowed from the agent.",
  },
  {
    id: "vercel-rm",
    decision: "ask",
    re: new RegExp(`${vc}(rm|remove)\\b`, "i"),
    reason: "Removing deployments.",
  },
  {
    id: "vercel-prod",
    decision: "ask",
    re: new RegExp(
      `${vc}(.*\\s)?(--prod\\b|--target[ =]production\\b|promote\\b|rollback\\b)`,
      "i",
    ),
    reason: "Changing PRODUCTION.",
  },
  {
    id: "vercel-env-write",
    decision: "ask",
    re: new RegExp(`${vc}env\\s+(add|rm|remove|update)\\b`, "i"),
    reason: "Changing environment variables.",
  },
  {
    id: "vercel-env-pull",
    decision: "ask",
    re: new RegExp(`${vc}env\\s+pull\\b`, "i"),
    reason: "Writes decrypted secrets to a local file.",
  },
  {
    id: "vercel-domains",
    decision: "ask",
    re: new RegExp(
      `${vc}(domains|dns|certs|alias)\\s+(add|rm|remove|set|move|transfer-in|buy|update|import|renew|auto-renew)\\b`,
      "i",
    ),
    reason: "Changing domains, DNS, certificates or aliases.",
  },
  {
    id: "vercel-api-mutation",
    decision: "ask",
    re: new RegExp(`${vc}api\\b.*(-X|--method)\\s*(POST|PUT|PATCH|DELETE)\\b`, "i"),
    reason: "Mutating Vercel API call.",
  },
  {
    id: "vercel-ai-gateway-key-create",
    decision: "deny",
    re: /\b(vercel|vc)(\.cmd|\.ps1|\.exe)?\b[^;&|]*\bai-gateway\s+api-keys\s+create\b/i,
    reason:
      "Creating an AI Gateway API key in the shell prints the plaintext secret key into agent context. Use vercel_ai_gateway_key_create for blind delivery into .env or Bitwarden.",
  },
  {
    id: "vercel-ai-gateway-mutate",
    decision: "ask",
    re: /\b(vercel|vc)(\.cmd|\.ps1|\.exe)?\b[^;&|]*\bai-gateway\s+(?:api-keys\s+(?:revoke|remove|rm|delete)|budgets\s+(?:set|remove)|rules\s+(?:add|update|edit|remove)|virtual-models\s+(?:create|update|edit|delete|remove|restore)|private-inference\s+\S+\s+(?:create|update|delete)|setup)\b/i,
    reason: "Mutating Vercel AI Gateway keys, budgets, routing rules, or local agent setup.",
  },
];

const provider: Provider = {
  id: "vercel",
  displayName: "Vercel",
  version: "1.0.0",
  bin: "vercel",
  setup: [{ bin: "vercel", pnpm: "vercel", docs: "https://vercel.com/docs/cli" }],
  onboarding: {
    whoami: "vercel_whoami",
    signIn: { command: "vercel login", note: "opens the browser" },
  },
  baseArgs: ["--non-interactive"],
  baseEnv: { NO_COLOR: "1", FORCE_COLOR: "0" },
  instructions: {
    read: "Read-only Vercel access (projects, deployments, build logs, env var names, domains, registrar domain availability/pricing, domain verification, DNS records, and AI Gateway eligibility/ZDR/free-tier preflight).",
    write:
      "Vercel write access (preview redeploys, domain assignment, DNS record creation/updates, and blind AI Gateway API key provisioning to .env or Bitwarden). Preview redeploys, domain/DNS edits, and blind key creation need approval; production changes, DNS record deletion, and domain purchases are privileged and need typed confirmation.",
  },
  tools,
  shellRules,
};

export default provider;
