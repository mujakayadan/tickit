import {
  APP_COMPONENT_KINDS,
  APP_LOG_TYPE_INPUTS,
  APP_SECRET_SCOPES,
  type App,
  compactApp,
  compactDroplet,
  type Deployment,
  type Droplet,
  type DropletSize,
  doApi,
  doPaginate,
  fetchAppLogsText,
  type ImageInfo,
  type KubernetesCluster,
  listAllDroplets,
  MAX_APP_LOG_TAIL,
  normalizeAppLogType,
  type RegionInfo,
  type SshKeyInfo,
  updateAppComponentSecrets,
} from "./client.ts";
import { assertBlindEnvFilePath, BITWARDEN_FIELD_PATTERN } from "./lib/core/blind-secrets.ts";
import { absPath } from "./lib/core/paths.ts";
import {
  bool,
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
import type { JsonObject, Provider, ShellRule, ToolContext } from "./lib/core/types.ts";

const dropletId = str("Droplet id.", { pattern: PATTERNS.numericId });
const appId = str("App Platform app id (UUID).", { pattern: PATTERNS.uuid });
const domain = str("Domain name, e.g. example.com.", { pattern: PATTERNS.hostname });
const slug = (desc: string) => str(desc, { pattern: PATTERNS.slug });
const sshKeyId = str("SSH key numeric id or MD5 colon fingerprint.", {
  pattern: "^([0-9]+|([0-9a-fA-F]{2}:){15}[0-9a-fA-F]{2})$",
});
const appEnvKey = str("Environment variable name (e.g. DATABASE_URL, AI_GATEWAY_API_KEY).", {
  pattern: "^[A-Za-z_][A-Za-z0-9_]{0,127}$",
});

type DropletArgs = { id: string };

function protectedTagScope(tagsFor: (args: DropletArgs, ctx: ToolContext) => Promise<string[]>) {
  return async (args: DropletArgs, ctx: ToolContext): Promise<void> => {
    const protectedTags = ctx.provider.scope.protectedTags ?? [];
    if (!protectedTags.length) return;
    const tags = await tagsFor(args, ctx);
    const hit = tags.find((t) => protectedTags.includes(t));
    if (hit) {
      throw new ToolError(
        `Droplet is tagged "${hit}", which is in providers.digitalocean.scope.protectedTags.`,
      );
    }
  };
}

const dropletTags = async (a: DropletArgs, ctx: ToolContext): Promise<string[]> => {
  const res = await doApi<{ droplet?: Droplet }>("GET", `/v2/droplets/${a.id}`, undefined, ctx);
  return res.droplet?.tags ?? [];
};
const guardProtected = protectedTagScope(dropletTags);

const tools = [
  tool({
    name: "digitalocean_account_get",
    title: "Account info",
    tier: "read",
    description: "Authenticated DigitalOcean account (email, team, status, limits).",
    run: async (_a, ctx) => {
      const res = await doApi<{ account?: JsonObject }>("GET", "/v2/account", undefined, ctx);
      return res.account ?? res;
    },
  }),
  tool({
    name: "digitalocean_balance_get",
    title: "Billing balance",
    tier: "read",
    description: "Month-to-date usage and account balance.",
    run: (_a, ctx) => doApi<JsonObject>("GET", "/v2/customers/my/balance", undefined, ctx),
  }),
  tool({
    name: "digitalocean_droplet_list",
    title: "List droplets",
    tier: "read",
    description:
      "Droplets (including GPU droplets when type is 'all' or 'gpus') with status, region, size, public IP and tags.",
    input: obj({
      tag: slug("Only droplets with this tag."),
      type: oneOf(
        ["all", "droplets", "gpus"],
        "Filter regular droplets, GPU droplets, or both.",
        "all",
      ),
    }),
    run: (a, ctx) =>
      listAllDroplets(
        {
          type: a.type,
          ...(a.tag ? { tag: a.tag } : {}),
        },
        ctx,
      ),
  }),
  tool({
    name: "digitalocean_droplet_get",
    title: "Get droplet",
    tier: "read",
    description: "Full details for one droplet.",
    input: obj({ id: dropletId }, ["id"]),
    run: async (a, ctx) => {
      const res = await doApi<{ droplet?: JsonObject }>(
        "GET",
        `/v2/droplets/${a.id}`,
        undefined,
        ctx,
      );
      return res.droplet ?? res;
    },
  }),
  tool({
    name: "digitalocean_size_list",
    title: "List droplet sizes",
    tier: "read",
    description:
      "Droplet sizes with vCPU, memory, disk, hourly price, available regions, and GPU info.",
    input: obj({
      gpusOnly: bool("Only return GPU-enabled sizes.", false),
      availableOnly: bool("Only return sizes marked available.", true),
    }),
    run: async (a, ctx) => {
      const qs = new URLSearchParams({ per_page: "200" });
      if (a.gpusOnly) qs.set("gpu_minimum", "1");
      const sizes = await doPaginate<DropletSize>(`/v2/sizes?${qs.toString()}`, "sizes", ctx);
      return sizes
        .filter((s) => !a.availableOnly || s.available !== false)
        .map((s) => ({
          slug: s.slug,
          available: s.available,
          regions: s.regions ?? [],
          vcpus: s.vcpus,
          memoryMb: s.memory,
          diskGb: s.disk,
          priceHourly: s.price_hourly,
          priceMonthly: s.price_monthly,
          description: s.description,
          ...(s.gpu_info ? { gpuInfo: s.gpu_info } : {}),
        }));
    },
  }),
  tool({
    name: "digitalocean_region_list",
    title: "List regions",
    tier: "read",
    description:
      "DigitalOcean regions with availability, features, and GPU size slugs (optionally filter by size slug).",
    input: obj({
      size: slug("Only regions advertising this size slug."),
      availableOnly: bool("Only return available regions.", true),
    }),
    run: async (a, ctx) => {
      const regions = await doPaginate<RegionInfo>("/v2/regions?per_page=200", "regions", ctx);
      return regions
        .filter(
          (r) =>
            (!a.availableOnly || r.available !== false) && (!a.size || r.sizes?.includes(a.size)),
        )
        .map((r) => ({
          slug: r.slug,
          name: r.name,
          available: r.available,
          features: r.features ?? [],
          gpuSizes: (r.sizes ?? []).filter((s) => s.startsWith("gpu-")),
        }));
    },
  }),
  tool({
    name: "digitalocean_image_list",
    title: "List images",
    tier: "read",
    description: "OS distribution, marketplace application, or user snapshot/custom images.",
    input: obj({
      type: oneOf(["distribution", "application", "user"], "Image category.", "distribution"),
      query: str("Case-insensitive substring filter on slug, name, or distribution.", {
        minLength: 1,
        maxLength: 80,
      }),
    }),
    run: async (a, ctx) => {
      const path =
        a.type === "user"
          ? "/v2/images?private=true&per_page=100"
          : `/v2/images?type=${a.type}&per_page=100`;
      const images = await doPaginate<ImageInfo>(path, "images", ctx);
      const needle = a.query?.toLowerCase();
      return images
        .filter((img) => {
          if (!needle) return true;
          return [img.slug, img.name, img.distribution].some(
            (v) => typeof v === "string" && v.toLowerCase().includes(needle),
          );
        })
        .map((img) => ({
          id: img.id,
          slug: img.slug ?? null,
          name: img.name,
          distribution: img.distribution,
          regions: img.regions ?? [],
          status: img.status,
        }));
    },
  }),
  tool({
    name: "digitalocean_ssh_key_list",
    title: "List SSH keys",
    tier: "read",
    description: "SSH keys registered on the DigitalOcean account (for droplet provisioning).",
    run: async (_a, ctx) => {
      const keys = await doPaginate<SshKeyInfo>("/v2/account/keys?per_page=200", "ssh_keys", ctx);
      return keys.map((k) => ({
        id: k.id,
        name: k.name,
        fingerprint: k.fingerprint,
      }));
    },
  }),
  tool({
    name: "digitalocean_app_list",
    title: "List apps",
    tier: "read",
    description: "App Platform apps with live URL and active/in-progress deployment phase.",
    run: async (_a, ctx) => {
      const apps = await doPaginate<App>("/v2/apps?per_page=100", "apps", ctx);
      return apps.map(compactApp);
    },
  }),
  tool({
    name: "digitalocean_app_get",
    title: "Get app",
    tier: "read",
    description: "Full App Platform app including spec (env values are redacted by the server).",
    input: obj({ appId }, ["appId"]),
    run: async (a, ctx) => {
      const res = await doApi<{ app?: JsonObject }>("GET", `/v2/apps/${a.appId}`, undefined, ctx);
      return res.app ?? res;
    },
  }),
  tool({
    name: "digitalocean_app_deployments",
    title: "List app deployments",
    tier: "read",
    description: "Recent deployments for an app with phase, cause and progress.",
    input: obj(
      { appId, limit: int("Maximum deployments.", { minimum: 1, maximum: 50, default: 10 }) },
      ["appId"],
    ),
    run: async (a, ctx) => {
      const res = await doApi<{ deployments?: Deployment[] }>(
        "GET",
        `/v2/apps/${a.appId}/deployments?per_page=${a.limit}`,
        undefined,
        ctx,
      );
      return (res.deployments ?? []).slice(0, a.limit).map((d) => ({
        ...pick(d, ["id", "phase", "cause", "created_at", "updated_at"]),
        progress: d.progress && pick(d.progress, ["success_steps", "error_steps", "total_steps"]),
      }));
    },
  }),
  tool({
    name: "digitalocean_app_logs",
    title: "App logs",
    tier: "read",
    description:
      "Recent build, deploy, runtime, or crashed-container (`run_restarted`) logs for an app component (type: 'build'/'BUILD', 'deploy'/'DEPLOY', 'run'/'RUN', 'run_restarted'/'RUN_RESTARTED'; tail: 1..5000 lines, default 200; pass deploymentId to inspect failed or historical deployments such as PRE_DEPLOY jobs).",
    input: obj(
      {
        appId,
        deploymentId: str("Deployment UUID to inspect (omit for active deployment).", {
          pattern: PATTERNS.uuid,
        }),
        component: slug("Component name (omit for all)."),
        type: oneOf(
          APP_LOG_TYPE_INPUTS,
          "Log type to fetch. Allowed values: 'build', 'deploy', 'run', 'run_restarted' (uppercase 'BUILD', 'DEPLOY', 'RUN', 'RUN_RESTARTED' also accepted; default 'run').",
          "run",
        ),
        tail: int(
          `Number of trailing lines to return (1..${MAX_APP_LOG_TAIL}, default 200; oldest lines are trimmed first if output exceeds 55,000 chars).`,
          { minimum: 1, maximum: MAX_APP_LOG_TAIL, default: 200 },
        ),
      },
      ["appId"],
    ),
    run: (a, ctx) =>
      fetchAppLogsText(
        a.appId,
        {
          type: normalizeAppLogType(a.type),
          tail: a.tail,
          ...(a.deploymentId ? { deploymentId: a.deploymentId } : {}),
          ...(a.component ? { component: a.component } : {}),
        },
        ctx,
      ),
  }),
  tool({
    name: "digitalocean_database_list",
    title: "List managed databases",
    tier: "read",
    description:
      "Managed database clusters (engine, version, status, size). Connection secrets are stripped.",
    run: async (_a, ctx) => {
      const dbs = await doPaginate<JsonObject>("/v2/databases?per_page=100", "databases", ctx);
      return dbs.map((d) =>
        pick(d, [
          "id",
          "name",
          "engine",
          "version",
          "status",
          "region",
          "size",
          "num_nodes",
          "created_at",
          "tags",
        ]),
      );
    },
  }),
  tool({
    name: "digitalocean_kubernetes_list",
    title: "List Kubernetes clusters",
    tier: "read",
    description: "DOKS clusters with version, status and node pools.",
    run: async (_a, ctx) => {
      const clusters = await doPaginate<KubernetesCluster>(
        "/v2/kubernetes/clusters?per_page=100",
        "kubernetes_clusters",
        ctx,
      );
      return clusters.map((c) => ({
        ...pick(c, ["id", "name", "region", "version", "created_at"]),
        status: c.status?.state,
        nodePools: c.node_pools?.map((p) =>
          pick(p, ["name", "size", "count", "auto_scale", "min_nodes", "max_nodes"]),
        ),
      }));
    },
  }),
  tool({
    name: "digitalocean_domain_records",
    title: "List DNS records",
    tier: "read",
    description: "DNS records for a domain.",
    input: obj({ domain }, ["domain"]),
    run: (a, ctx) =>
      doPaginate<JsonObject>(
        `/v2/domains/${encodeURIComponent(a.domain)}/records?per_page=200`,
        "domain_records",
        ctx,
      ),
  }),

  tool({
    name: "digitalocean_app_redeploy",
    title: "Redeploy app",
    tier: "write",
    description: "Trigger a new deployment of an app's current spec. Does not wait for completion.",
    input: obj(
      {
        appId,
        forceRebuild: bool("Force a rebuild instead of reusing the previous build.", false),
      },
      ["appId"],
    ),
    summarize: (a) => `app ${a.appId}${a.forceRebuild ? " (force rebuild)" : ""}`,
    run: (a, ctx) =>
      doApi<JsonObject>(
        "POST",
        `/v2/apps/${a.appId}/deployments`,
        { force_build: a.forceRebuild },
        ctx,
      ),
  }),
  tool({
    name: "digitalocean_app_secret_set",
    title: "Inject App Platform component secrets blindly",
    tier: "write",
    description:
      'Blindly inject `type: "SECRET"` environment variables (default `scope: "RUN_TIME"`) into a DigitalOcean App Platform component (`services`, `workers`, `jobs`, `functions`, `static_sites`) or app-wide `spec.envs` (`appLevel: true`) from unlocked Bitwarden items (`bitwardenMappings`) and/or selected keys of a local `.env` file (`envFile`). Preserves existing `EV[1:...]` secrets during `PUT /v2/apps/{appId}`, verifies server-side encryption, never exposes secret values in inputs or outputs, and requires typed confirm matching "secret:<appId>:<component>" (or "secret:<appId>:app").',
    input: obj(
      {
        appId,
        component: slug("Target App Platform component name (omit only when appLevel is true)."),
        componentKind: oneOf(
          APP_COMPONENT_KINDS,
          "Optional component section when two sections share a component name.",
        ),
        appLevel: bool("Target app-wide spec.envs instead of a single component.", false),
        scope: oneOf(
          APP_SECRET_SCOPES,
          "Environment variable runtime/build scope (defaults to RUN_TIME).",
          "RUN_TIME",
        ),
        bitwardenMappings: list(
          obj(
            {
              envKey: appEnvKey,
              itemId: str("Bitwarden item UUID (from bitwarden_search_items).", {
                minLength: 1,
                maxLength: 200,
              }),
              field: str(
                'Bitwarden field selector: "password", "username", "totp", "notes", or "custom:<fieldName>".',
                {
                  minLength: 1,
                  maxLength: 220,
                  pattern: BITWARDEN_FIELD_PATTERN,
                  default: "password",
                },
              ),
            },
            ["envKey", "itemId"],
          ),
          "Secrets to load in memory from an unlocked Bitwarden vault (~/.ops/bitwarden.session or BW_SESSION).",
          { minItems: 1, maxItems: 50 },
        ),
        envFile: obj(
          {
            path: absPath(
              "Absolute path to a local .env file (.env, .env.<suffix>, or <name>.env).",
            ),
            keys: list(appEnvKey, "Explicit variable names to read from the .env file.", {
              minItems: 1,
              maxItems: 50,
            }),
          },
          ["path", "keys"],
        ),
        confirm: str(
          'Typed confirmation. Must equal "secret:<appId>:<component>" (or "secret:<appId>:app" when appLevel is true) after explicit user approval.',
          { minLength: 12, maxLength: 200 },
        ),
      },
      ["appId", "confirm"],
    ),
    scope: (a, pcfg) => {
      if (!a.envFile) return undefined;
      try {
        assertBlindEnvFilePath(
          a.envFile.path,
          pcfg.scope.allowedRoots,
          "digitalocean",
          process.env,
          {
            mustExist: true,
          },
        );
        return undefined;
      } catch (err) {
        return (err as Error).message;
      }
    },
    summarize: (a) => {
      const keys = [
        ...(a.bitwardenMappings ?? []).map((m) => m.envKey),
        ...(a.envFile?.keys ?? []),
      ];
      const target = a.appLevel ? "app" : (a.component ?? "(unspecified)");
      return `app ${a.appId} [${target}] (${a.scope}): set ${keys.length} SECRET env(s) (${keys.join(", ")})`;
    },
    run: (a, ctx) =>
      updateAppComponentSecrets(a, ctx, {
        allowedRoots: ctx.provider.scope.allowedRoots,
      }),
  }),
  tool({
    name: "digitalocean_droplet_create",
    title: "Create droplet",
    tier: "write",
    description:
      "Create a regular or GPU Droplet. Confirm exact name, region, size, image, SSH keys, and hourly price with the user first (GPU Droplets keep billing when powered off).",
    input: obj(
      {
        name: str("Droplet hostname.", { pattern: PATTERNS.hostname }),
        region: slug("Region slug (e.g. nyc2, atl1)."),
        size: slug("Size slug (e.g. gpu-l40sx1-48gb, gpu-h100x1-80gb, s-2vcpu-4gb)."),
        image: str("Image slug or numeric image id (e.g. ubuntu-24-04-x64).", {
          pattern: "^[A-Za-z0-9._-]{1,128}$",
        }),
        sshKeys: list(sshKeyId, "SSH key ids or fingerprints from digitalocean_ssh_key_list.", {
          maxItems: 20,
        }),
        tags: list(slug("Tag name."), "Optional tags.", { maxItems: 20 }),
        backups: bool("Enable automated backups.", false),
        monitoring: bool("Install DigitalOcean monitoring agent.", true),
        vpcUuid: str("Optional VPC UUID.", { pattern: PATTERNS.uuid }),
        userData: str("Optional cloud-init user_data script.", { minLength: 1, maxLength: 65536 }),
      },
      ["name", "region", "size", "image"],
    ),
    summarize: (a) => `create droplet ${a.name} (${a.size} in ${a.region}, image ${a.image})`,
    run: async (a, ctx) => {
      const payload: Record<string, unknown> = {
        name: a.name,
        region: a.region,
        size: a.size,
        image: /^\d+$/.test(a.image) ? Number(a.image) : a.image,
        backups: a.backups,
        monitoring: a.monitoring,
      };
      if (a.sshKeys?.length) payload.ssh_keys = a.sshKeys;
      if (a.tags?.length) payload.tags = a.tags;
      if (a.vpcUuid) payload.vpc_uuid = a.vpcUuid;
      if (a.userData) payload.user_data = a.userData;

      const res = await doApi<{ droplet?: Droplet; links?: JsonObject }>(
        "POST",
        "/v2/droplets",
        payload,
        ctx,
      );
      return {
        droplet: res.droplet ? compactDroplet(res.droplet) : undefined,
        ...(res.links ? { links: res.links } : {}),
      };
    },
  }),
  tool({
    name: "digitalocean_droplet_snapshot",
    title: "Snapshot droplet",
    tier: "write",
    description: "Take a snapshot of a droplet (safe pre-change backup).",
    input: obj({ id: dropletId, name: slug("Snapshot name.") }, ["id", "name"]),
    summarize: (a) => `droplet ${a.id} → snapshot "${a.name}"`,
    run: (a, ctx) =>
      doApi<JsonObject>(
        "POST",
        `/v2/droplets/${a.id}/actions`,
        { type: "snapshot", name: a.name },
        ctx,
      ),
  }),
  tool({
    name: "digitalocean_domain_record_create",
    title: "Create DNS record",
    tier: "write",
    description: "Create a DNS record on a DigitalOcean-managed domain.",
    input: obj(
      {
        domain,
        type: oneOf(["A", "AAAA", "CNAME", "TXT", "MX", "CAA", "NS", "SRV"], "Record type."),
        name: str("Record name ('@' for apex).", { pattern: "^(@|[A-Za-z0-9_.*-]{1,253})$" }),
        data: str("Record data.", { minLength: 1, maxLength: 1024 }),
        ttl: int("TTL in seconds.", { minimum: 30, maximum: 86400, default: 1800 }),
      },
      ["domain", "type", "name", "data"],
    ),
    summarize: (a) => `${a.type} ${a.name}.${a.domain} → ${a.data} (ttl ${a.ttl})`,
    run: (a, ctx) =>
      doApi<JsonObject>(
        "POST",
        `/v2/domains/${encodeURIComponent(a.domain)}/records`,
        { type: a.type, name: a.name, data: a.data, ttl: a.ttl },
        ctx,
      ),
  }),

  tool({
    name: "digitalocean_droplet_reboot",
    title: "Reboot droplet",
    tier: "privileged",
    description: "Gracefully reboot a droplet (causes downtime).",
    input: obj({ id: dropletId }, ["id"]),
    confirmHint: '"reboot:<droplet id>"',
    confirm: (a) => `reboot:${a.id}`,
    summarize: (a) => `reboot droplet ${a.id}`,
    run: async (a, ctx) => {
      await guardProtected(a, ctx);
      return doApi<JsonObject>("POST", `/v2/droplets/${a.id}/actions`, { type: "reboot" }, ctx);
    },
  }),
  tool({
    name: "digitalocean_droplet_power_off",
    title: "Power off droplet",
    tier: "privileged",
    description: "Hard power-off a droplet (immediate outage; billing continues).",
    input: obj({ id: dropletId }, ["id"]),
    confirmHint: '"power-off:<droplet id>"',
    confirm: (a) => `power-off:${a.id}`,
    summarize: (a) => `power off droplet ${a.id}`,
    run: async (a, ctx) => {
      await guardProtected(a, ctx);
      return doApi<JsonObject>("POST", `/v2/droplets/${a.id}/actions`, { type: "power_off" }, ctx);
    },
  }),
  tool({
    name: "digitalocean_droplet_delete",
    title: "Destroy droplet",
    tier: "privileged",
    description: "Permanently destroy a droplet and stop billing (required to stop GPU billing).",
    input: obj({ id: dropletId }, ["id"]),
    confirmHint: '"destroy:<droplet id>"',
    confirm: (a) => `destroy:${a.id}`,
    summarize: (a) => `destroy droplet ${a.id}`,
    run: async (a, ctx) => {
      await guardProtected(a, ctx);
      await doApi<void>("DELETE", `/v2/droplets/${a.id}`, undefined, ctx);
      return { deleted: true, id: a.id };
    },
  }),
  tool({
    name: "digitalocean_domain_record_delete",
    title: "Delete DNS record",
    tier: "privileged",
    description: "Delete a DNS record by id.",
    input: obj({ domain, recordId: str("Record id.", { pattern: PATTERNS.numericId }) }, [
      "domain",
      "recordId",
    ]),
    confirmHint: '"<domain>/<record id>"',
    confirm: (a) => `${a.domain}/${a.recordId}`,
    summarize: (a) => `delete record ${a.recordId} on ${a.domain}`,
    run: async (a, ctx) => {
      await doApi<void>(
        "DELETE",
        `/v2/domains/${encodeURIComponent(a.domain)}/records/${a.recordId}`,
        undefined,
        ctx,
      );
      return { deleted: true, domain: a.domain, recordId: a.recordId };
    },
  }),
];

const doctl = String.raw`\bdoctl(\.exe)?\s+`;
const shellRules: ShellRule[] = [
  {
    id: "do-cluster-delete",
    decision: "deny",
    re: new RegExp(`${doctl}(kubernetes|k8s)\\s+cluster\\s+(delete|rm)\\b`, "i"),
    reason: "Deleting Kubernetes clusters is not allowed from the agent.",
  },
  {
    id: "do-db-delete",
    decision: "deny",
    re: new RegExp(`${doctl}databases\\s+(delete|rm)\\b`, "i"),
    reason: "Deleting managed databases is not allowed from the agent.",
  },
  {
    id: "do-apps-delete",
    decision: "deny",
    re: new RegExp(`${doctl}apps\\s+(delete|rm)\\b`, "i"),
    reason: "Deleting App Platform apps is not allowed from the agent.",
  },
  {
    id: "do-delete",
    decision: "ask",
    re: new RegExp(`${doctl}.*\\b(delete|rm|destroy|purge)\\b`, "i"),
    reason: "Deleting DigitalOcean resources.",
  },
  {
    id: "do-power",
    decision: "ask",
    re: new RegExp(
      `${doctl}compute\\s+droplet-action\\s+(power-off|power-cycle|shutdown|reboot|restore|rebuild|resize)\\b`,
      "i",
    ),
    reason: "Disruptive droplet action.",
  },
  {
    id: "do-firewall",
    decision: "ask",
    re: new RegExp(
      `${doctl}compute\\s+firewall\\s+(create|update|add-rules|remove-rules|add-droplets|remove-droplets)\\b`,
      "i",
    ),
    reason: "Changing cloud firewall rules.",
  },
  {
    id: "do-apps-update",
    decision: "ask",
    re: new RegExp(`${doctl}apps\\s+(update|create|create-deployment)\\b`, "i"),
    reason: "Changing or deploying an App Platform app.",
  },
  {
    id: "do-auth",
    decision: "ask",
    re: new RegExp(`${doctl}auth\\s+(init|remove|switch)\\b`, "i"),
    reason: "Changing doctl authentication context.",
  },
];

const provider: Provider = {
  id: "digitalocean",
  displayName: "DigitalOcean",
  version: "1.1.0",
  bin: "node",
  onboarding: {
    whoami: "digitalocean_account_get",
    signIn: {
      command: "doctl auth init",
      note: "creates doctl config.yaml, or set DIGITALOCEAN_ACCESS_TOKEN / ~/.ops/digitalocean.token from https://cloud.digitalocean.com/account/api/tokens",
    },
  },
  instructions: {
    read: "Read-only DigitalOcean access via REST API v2 (droplets including GPU droplets, sizes, regions, images, SSH keys, App Platform, databases, DOKS, DNS, billing).",
    write:
      "DigitalOcean write access via REST API v2 (droplet create/snapshot, App Platform redeploy and blind Bitwarden/.env component secret updates, DNS records). Every call requires user approval; privileged tools (reboot, power-off, destroy, DNS delete) require typed confirmation.",
  },
  tools,
  shellRules,
};

export default provider;
