import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  bool,
  freeform,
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
  Args,
  JsonObject,
  Provider,
  ProviderConfig,
  ShellRule,
  ToolContext,
} from "./lib/core/types.ts";

const region = str(
  "AWS region (defaults to providers.aws.defaultRegion or the CLI profile's region).",
  { pattern: PATTERNS.awsRegion },
);
const instanceIds = list(
  str("EC2 instance id.", { pattern: "^i-[0-9a-f]{8,17}$" }),
  "EC2 instance ids.",
  { minItems: 1, maxItems: 20 },
);
const stackName = str("CloudFormation stack name or id.", {
  pattern: "^[A-Za-z][A-Za-z0-9:/_.-]{0,255}$",
});
const changeSetName = str("Change set name.", { pattern: "^[A-Za-z][A-Za-z0-9-]{0,127}$" });
const cluster = str("ECS cluster name or ARN.", { pattern: "^[A-Za-z0-9:/_.-]{1,255}$" });
const service = str("ECS service name or ARN.", { pattern: "^[A-Za-z0-9:/_.-]{1,255}$" });

export const CLOUDFRONT_FUNCTION_MAX_BYTES = 10 * 1024;
export const CLOUDFRONT_INVALIDATION_MAX_PATHS = 50;

const cloudFrontDistributionId = str("CloudFront distribution ID (e.g. E1234567890ABC).", {
  pattern: "^[A-Z0-9]{10,25}$",
});
const cloudFrontFunctionName = str(
  "CloudFront Function name (1-64 chars: letters, digits, hyphens, underscores).",
  { pattern: "^[A-Za-z0-9_-]{1,64}$" },
);
const cloudFrontFunctionArn = str(
  "Published CloudFront Function ARN (arn:aws:cloudfront::<account>:function/<name>).",
  { pattern: "^arn:aws[a-z-]*:cloudfront::[0-9]{12}:function/[A-Za-z0-9_-]{1,64}$" },
);
const cloudFrontEventType = oneOf(
  ["viewer-request", "viewer-response"],
  "CloudFront viewer event type for the default cache behavior.",
);
const cloudFrontRuntime = oneOf(
  ["cloudfront-js-2.0", "cloudfront-js-1.0"],
  "CloudFront Functions JavaScript runtime.",
  "cloudfront-js-2.0",
);
const cloudFrontStage = oneOf(["DEVELOPMENT", "LIVE"], "CloudFront Function stage.");
const cloudFrontEtag = str("Expected CloudFront ETag for optimistic concurrency control.", {
  pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$",
});
const cloudFrontInvalidationPath = str(
  "Invalidation path starting with '/' (e.g. '/*' or '/assets/*'; '*' wildcard only allowed at the end).",
  { pattern: "^/[^\\s]{0,1023}$", minLength: 1, maxLength: 1024 },
);

const READ_OPERATION = /^(describe|list|get|lookup|search|batch-get|head)-/;
const SECRET_OPERATIONS = [
  /^get-secret-value$/,
  /^batch-get-secret-value$/,
  /^get-parameters?(-by-path)?$/,
  /^get-password-data$/,
  /^get-login-password$/,
  /^get-authorization-token$/,
  /^get-session-token$/,
  /^get-federation-token$/,
  /^get-credentials/,
  /^get-role-credentials$/,
  /^get-cluster-credentials/,
  /^get-token$/,
  /^get-object(-torrent)?$/,
  /decrypt/,
  /^get-console-output$/,
  /^get-function$/,
  /^get-query-results$/,
];

type Tags = { Key?: string; Value?: string }[];

interface CallerIdentity {
  Account: string;
  Arn: string;
  UserId: string;
}

interface Ec2Instance {
  InstanceId: string;
  Tags?: Tags;
  State?: { Name?: string };
  InstanceType?: string;
  Placement?: { AvailabilityZone?: string };
  PrivateIpAddress?: string;
  PublicIpAddress?: string;
  LaunchTime?: string;
}

interface CfnStack extends JsonObject {
  DriftInformation?: { StackDriftStatus?: string };
  Parameters?: { ParameterKey: string; ParameterValue?: string }[];
  Capabilities?: string[];
}

interface EcsService extends JsonObject {
  deployments?: JsonObject[];
  events?: { createdAt: string; message: string }[];
}

interface CostResponse {
  ResultsByTime?: {
    Groups?: { Keys: string[]; Metrics: { UnblendedCost: { Amount: string } } }[];
  }[];
}

type CloudFrontEventType = "viewer-request" | "viewer-response";

interface CloudFrontFunctionAssociation {
  FunctionARN: string;
  EventType: CloudFrontEventType;
}

interface CloudFrontLambdaAssociation {
  LambdaFunctionARN?: string;
  EventType?: string;
}

interface CloudFrontDefaultCacheBehavior extends JsonObject {
  TargetOriginId?: string;
  ViewerProtocolPolicy?: string;
  FunctionAssociations?: {
    Quantity: number;
    Items?: CloudFrontFunctionAssociation[];
  };
  LambdaFunctionAssociations?: {
    Quantity: number;
    Items?: CloudFrontLambdaAssociation[];
  };
}

export interface CloudFrontDistributionConfig extends JsonObject {
  Comment?: string;
  Enabled?: boolean;
  DefaultRootObject?: string;
  Aliases?: { Quantity: number; Items?: string[] };
  DefaultCacheBehavior?: CloudFrontDefaultCacheBehavior;
}

interface CloudFrontDistributionSummary {
  Id?: string;
  ARN?: string;
  DomainName?: string;
  Status?: string;
  Enabled?: boolean;
  Comment?: string;
  LastModifiedTime?: string;
  Aliases?: { Quantity?: number; Items?: string[] };
  DefaultCacheBehavior?: CloudFrontDefaultCacheBehavior;
}

interface CloudFrontKeyValueStoreAssociations {
  Quantity: number;
  Items?: { KeyValueStoreARN: string }[];
}

interface CloudFrontFunctionConfig {
  Comment: string;
  Runtime: "cloudfront-js-2.0" | "cloudfront-js-1.0";
  KeyValueStoreAssociations?: CloudFrontKeyValueStoreAssociations;
}

interface CloudFrontFunctionSummary {
  Name?: string;
  Status?: string;
  FunctionConfig?: CloudFrontFunctionConfig;
  FunctionMetadata?: {
    FunctionARN?: string;
    Stage?: string;
    CreatedTime?: string;
    LastModifiedTime?: string;
  };
}

interface CloudFrontFunctionResponse {
  ETag?: string;
  Location?: string;
  FunctionSummary?: CloudFrontFunctionSummary;
}

interface CloudFrontDistributionConfigResponse {
  ETag?: string;
  DistributionConfig?: CloudFrontDistributionConfig;
}

interface CloudFrontUpdateDistributionResponse {
  ETag?: string;
  Distribution?: {
    Id?: string;
    ARN?: string;
    Status?: string;
    DomainName?: string;
    LastModifiedTime?: string;
  };
}

interface CloudFrontInvalidationResponse {
  Location?: string;
  Invalidation?: {
    Id?: string;
    Status?: string;
    CreateTime?: string;
    InvalidationBatch?: {
      Paths?: { Quantity?: number; Items?: string[] };
      CallerReference?: string;
    };
  };
}

function assertTypedConfirm(actual: string, expected: string): void {
  if (actual !== expected) {
    throw new ToolError(
      `Confirmation mismatch. Re-run with confirm="${expected}" only after the user explicitly approves this exact target.`,
    );
  }
}

export function validateCloudFrontFunctionCode(code: string): number {
  if (!code.trim()) {
    throw new ToolError("CloudFront Function code must not be empty.");
  }
  const bytes = Buffer.byteLength(code, "utf8");
  if (bytes > CLOUDFRONT_FUNCTION_MAX_BYTES) {
    throw new ToolError(
      `CloudFront Function code is ${bytes} bytes, exceeding the ${CLOUDFRONT_FUNCTION_MAX_BYTES}-byte (10 KiB) CloudFront limit.`,
    );
  }
  return bytes;
}

export function validateInvalidationPaths(paths: readonly string[]): string[] {
  if (paths.length === 0) {
    throw new ToolError("Provide at least one invalidation path (e.g. '/*').");
  }
  if (paths.length > CLOUDFRONT_INVALIDATION_MAX_PATHS) {
    throw new ToolError(
      `Too many invalidation paths (${paths.length}); maximum is ${CLOUDFRONT_INVALIDATION_MAX_PATHS}.`,
    );
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const p of paths) {
    if (!p.startsWith("/")) {
      throw new ToolError(`Invalidation path "${p}" must start with "/".`);
    }
    if (p.length > 1024) {
      throw new ToolError(`Invalidation path "${p.slice(0, 40)}..." exceeds 1024 characters.`);
    }
    if (/\s/.test(p)) {
      throw new ToolError(`Invalidation path "${p}" must not contain whitespace.`);
    }
    for (let i = 0; i < p.length; i++) {
      const code = p.charCodeAt(i);
      if (code < 0x20 || code === 0x7f) {
        throw new ToolError("Invalidation path must not contain control characters.");
      }
    }
    const starIdx = p.indexOf("*");
    if (starIdx !== -1 && starIdx !== p.length - 1) {
      throw new ToolError(
        `Invalidation path "${p}" may only use "*" wildcard at the end of the path.`,
      );
    }
    if (!seen.has(p)) {
      seen.add(p);
      unique.push(p);
    }
  }
  return unique;
}

export function attachFunctionToDistributionConfig(
  config: CloudFrontDistributionConfig,
  functionArn: string,
  eventType: CloudFrontEventType,
): {
  updatedConfig: CloudFrontDistributionConfig;
  previousFunctionArn: string | null;
  functionAssociations: CloudFrontFunctionAssociation[];
  changed: boolean;
} {
  const defaultBehavior = config.DefaultCacheBehavior;
  if (!defaultBehavior || typeof defaultBehavior !== "object") {
    throw new ToolError("DistributionConfig is missing DefaultCacheBehavior.");
  }
  const lambdaConflicts = (defaultBehavior.LambdaFunctionAssociations?.Items ?? []).filter(
    (item) => item.EventType === eventType,
  );
  if (lambdaConflicts.length > 0) {
    throw new ToolError(
      `DefaultCacheBehavior already has a Lambda@Edge association for "${eventType}". CloudFront does not allow both Lambda@Edge and a CloudFront Function on the same event type.`,
    );
  }
  const existing = defaultBehavior.FunctionAssociations?.Items ?? [];
  const previous = existing.find((item) => item.EventType === eventType);
  const previousFunctionArn = previous?.FunctionARN ?? null;
  if (previousFunctionArn === functionArn) {
    return {
      updatedConfig: structuredClone(config),
      previousFunctionArn,
      functionAssociations: existing.map((item) => ({ ...item })),
      changed: false,
    };
  }
  const nextItems: CloudFrontFunctionAssociation[] = [
    ...existing.filter((item) => item.EventType !== eventType).map((item) => ({ ...item })),
    { FunctionARN: functionArn, EventType: eventType },
  ];
  const updatedConfig = structuredClone(config);
  updatedConfig.DefaultCacheBehavior = {
    ...updatedConfig.DefaultCacheBehavior,
    FunctionAssociations: {
      Quantity: nextItems.length,
      Items: nextItems,
    },
  };
  return {
    updatedConfig,
    previousFunctionArn,
    functionAssociations: nextItems,
    changed: true,
  };
}

function isNoSuchFunctionError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\bNoSuchFunctionExists\b/i.test(msg);
}

async function withTempFile<T>(
  filename: string,
  content: string,
  fn: (filePath: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ops-aws-cf-"));
  const filePath = join(dir, filename);
  try {
    writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
    return await fn(filePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function regionArgs(a: { region?: string }, pcfg: ProviderConfig): string[] {
  const r = a.region ?? pcfg.defaultRegion;
  return r ? ["--region", r] : [];
}

let callerIdentity: CallerIdentity | undefined;
async function scope(a: Args, pcfg: ProviderConfig, ctx: ToolContext): Promise<string | undefined> {
  const regions = pcfg.scope.allowedRegions ?? [];
  const r = (typeof a.region === "string" ? a.region : undefined) ?? pcfg.defaultRegion;
  if (regions.length && r && !regions.includes(r)) {
    return `region "${r}" is not in providers.aws.scope.allowedRegions`;
  }
  const accounts = pcfg.scope.allowedAccounts ?? [];
  if (accounts.length) {
    callerIdentity ??= await ctx.cli<CallerIdentity>(["sts", "get-caller-identity"], {
      parse: "json",
    });
    if (!accounts.includes(callerIdentity.Account)) {
      return `account ${callerIdentity.Account} is not in providers.aws.scope.allowedAccounts`;
    }
  }
  return undefined;
}

/** Hide environment variable values (Lambda, ECS, Batch, ...) in API responses. */
export function hideEnvValues(value: unknown, parentKey = ""): unknown {
  if (Array.isArray(value)) {
    if (/^environment$/i.test(parentKey)) {
      return value.map((e: unknown) =>
        e && typeof e === "object" && "value" in e ? { ...e, value: "[hidden]" } : e,
      );
    }
    return value.map((v: unknown) => hideEnvValues(v, parentKey));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]: [string, unknown]) => {
        if (k === "Variables" && /^environment$/i.test(parentKey) && v && typeof v === "object") {
          return [k, Object.fromEntries(Object.keys(v).map((name) => [name, "[hidden]"]))];
        }
        return [k, hideEnvValues(v, k)];
      }),
    );
  }
  return value;
}

const tag = (tags: Tags | undefined, key: string) => tags?.find((t) => t.Key === key)?.Value;

const tools = [
  tool({
    name: "aws_whoami",
    title: "Caller identity",
    tier: "read",
    description:
      "Account, ARN and user id for this tier's AWS credentials (verifies which profile is active).",
    run: (_a, { cli }) => cli(["sts", "get-caller-identity"], { parse: "json" }),
  }),
  tool({
    name: "aws_ec2_instances",
    title: "List EC2 instances",
    tier: "read",
    description: "EC2 instances with state, type, AZ, IPs and Name tag.",
    input: obj({
      region,
      state: oneOf(
        ["pending", "running", "stopping", "stopped", "shutting-down", "terminated"],
        "Instance state filter.",
      ),
      nameContains: str("Filter on Name tag substring.", { maxLength: 100 }),
    }),
    scope,
    run: async (a, ctx) => {
      const args = ["ec2", "describe-instances", ...regionArgs(a, ctx.provider)];
      const filters: string[] = [];
      if (a.state) filters.push(`Name=instance-state-name,Values=${a.state}`);
      if (a.nameContains) {
        filters.push(`Name=tag:Name,Values=*${a.nameContains.replace(/[,*]/g, "")}*`);
      }
      if (filters.length) args.push("--filters", ...filters);
      const res = await ctx.cli<{ Reservations?: { Instances: Ec2Instance[] }[] }>(args, {
        parse: "json",
      });
      return (res.Reservations ?? [])
        .flatMap((r) => r.Instances)
        .map((i) => ({
          id: i.InstanceId,
          name: tag(i.Tags, "Name"),
          state: i.State?.Name,
          type: i.InstanceType,
          az: i.Placement?.AvailabilityZone,
          privateIp: i.PrivateIpAddress,
          publicIp: i.PublicIpAddress,
          launched: i.LaunchTime,
        }));
    },
  }),
  tool({
    name: "aws_s3_buckets",
    title: "List S3 buckets",
    tier: "read",
    description: "S3 buckets in the account.",
    scope,
    run: async (_a, { cli }) =>
      (await cli<{ Buckets?: JsonObject[] }>(["s3api", "list-buckets"], { parse: "json" }))
        .Buckets ?? [],
  }),
  tool({
    name: "aws_s3_objects",
    title: "List S3 objects",
    tier: "read",
    description: "List object keys (metadata only, never content) under a prefix.",
    input: obj(
      {
        bucket: str("Bucket name.", { pattern: "^[a-z0-9][a-z0-9.-]{1,62}$" }),
        prefix: str("Key prefix.", { maxLength: 1024 }),
        maxItems: int("Maximum keys.", { minimum: 1, maximum: 1000, default: 100 }),
      },
      ["bucket"],
    ),
    scope,
    run: async (a, { cli }) => {
      const args = ["s3api", "list-objects-v2", "--bucket", a.bucket];
      args.push("--max-items", String(a.maxItems));
      if (a.prefix) args.push(`--prefix=${a.prefix}`);
      const res = await cli<{ Contents?: JsonObject[]; NextToken?: string } | null>(args, {
        parse: "json",
      });
      return {
        objects: (res?.Contents ?? []).map((o) =>
          pick(o, ["Key", "Size", "LastModified", "StorageClass"]),
        ),
        nextToken: res?.NextToken,
      };
    },
  }),
  tool({
    name: "aws_lambda_functions",
    title: "List Lambda functions",
    tier: "read",
    description:
      "Lambda functions with runtime, memory, timeout and last modified (env values hidden).",
    input: obj({ region }),
    scope,
    run: async (a, ctx) => {
      const res = await ctx.cli<{ Functions?: JsonObject[] }>(
        ["lambda", "list-functions", ...regionArgs(a, ctx.provider)],
        { parse: "json" },
      );
      return (res.Functions ?? []).map((f) =>
        pick(f, [
          "FunctionName",
          "Runtime",
          "MemorySize",
          "Timeout",
          "LastModified",
          "Handler",
          "PackageType",
        ]),
      );
    },
  }),
  tool({
    name: "aws_logs_search",
    title: "Search CloudWatch logs",
    tier: "read",
    description:
      "Search a CloudWatch Logs group over a recent time window with an optional filter pattern.",
    input: obj(
      {
        logGroup: str("Log group name.", { pattern: "^[A-Za-z0-9_./#-]{1,512}$" }),
        filterPattern: str(
          "CloudWatch filter pattern, e.g. 'ERROR' or '{ $.level = \"error\" }'.",
          { maxLength: 1024 },
        ),
        minutes: int("Look-back window in minutes.", { minimum: 1, maximum: 10080, default: 60 }),
        limit: int("Maximum events.", { minimum: 1, maximum: 1000, default: 100 }),
        region,
      },
      ["logGroup"],
    ),
    scope,
    run: async (a, ctx) => {
      const args = [
        "logs",
        "filter-log-events",
        "--log-group-name",
        a.logGroup,
        "--start-time",
        String(Date.now() - a.minutes * 60000),
        "--max-items",
        String(a.limit),
        ...regionArgs(a, ctx.provider),
      ];
      if (a.filterPattern) args.push(`--filter-pattern=${a.filterPattern}`);
      const res = await ctx.cli<{
        events?: { timestamp: number; logStreamName: string; message: string }[];
      }>(args, { parse: "json" });
      return (res.events ?? [])
        .map(
          (e) => `${new Date(e.timestamp).toISOString()} ${e.logStreamName} ${e.message.trimEnd()}`,
        )
        .join("\n");
    },
  }),
  tool({
    name: "aws_cfn_stacks",
    title: "List CloudFormation stacks",
    tier: "read",
    description: "Active CloudFormation stacks with status and drift.",
    input: obj({ region }),
    scope,
    run: async (a, ctx) => {
      const res = await ctx.cli<{ Stacks?: CfnStack[] }>(
        ["cloudformation", "describe-stacks", ...regionArgs(a, ctx.provider)],
        { parse: "json" },
      );
      return (res.Stacks ?? []).map((s) => ({
        ...pick(s, [
          "StackName",
          "StackStatus",
          "StackStatusReason",
          "LastUpdatedTime",
          "CreationTime",
        ]),
        drift: s.DriftInformation?.StackDriftStatus,
      }));
    },
  }),
  tool({
    name: "aws_cfn_stack_events",
    title: "CloudFormation stack events",
    tier: "read",
    description: "Most recent stack events, useful to find the failing resource in a rollback.",
    input: obj(
      {
        stack: stackName,
        limit: int("Maximum events.", { minimum: 1, maximum: 200, default: 40 }),
        region,
      },
      ["stack"],
    ),
    scope,
    run: async (a, ctx) => {
      const res = await ctx.cli<{ StackEvents?: JsonObject[] }>(
        [
          "cloudformation",
          "describe-stack-events",
          "--stack-name",
          a.stack,
          "--max-items",
          String(a.limit),
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "json" },
      );
      return (res.StackEvents ?? []).map((e) =>
        pick(e, [
          "Timestamp",
          "LogicalResourceId",
          "ResourceType",
          "ResourceStatus",
          "ResourceStatusReason",
        ]),
      );
    },
  }),
  tool({
    name: "aws_ecs_services",
    title: "ECS services",
    tier: "read",
    description:
      "Services in an ECS cluster with desired/running counts, task definition and latest deployment state.",
    input: obj({ cluster, region }, ["cluster"]),
    scope,
    run: async (a, ctx) => {
      const r = regionArgs(a, ctx.provider);
      const listed = await ctx.cli<{ serviceArns?: string[] }>(
        ["ecs", "list-services", "--cluster", a.cluster, ...r],
        { parse: "json" },
      );
      const arns = listed.serviceArns ?? [];
      if (!arns.length) return [];
      const res = await ctx.cli<{ services?: EcsService[] }>(
        [
          "ecs",
          "describe-services",
          "--cluster",
          a.cluster,
          "--services",
          ...arns.slice(0, 10),
          ...r,
        ],
        { parse: "json" },
      );
      return (res.services ?? []).map((s) => ({
        ...pick(s, [
          "serviceName",
          "status",
          "desiredCount",
          "runningCount",
          "pendingCount",
          "taskDefinition",
          "launchType",
        ]),
        deployments: s.deployments?.map((d) =>
          pick(d, [
            "status",
            "rolloutState",
            "rolloutStateReason",
            "runningCount",
            "desiredCount",
            "updatedAt",
          ]),
        ),
        recentEvents: s.events?.slice(0, 5).map((e) => `${e.createdAt} ${e.message}`),
      }));
    },
  }),
  tool({
    name: "aws_cloudwatch_alarms",
    title: "CloudWatch alarms",
    tier: "read",
    description: "CloudWatch metric alarms, by default only those currently in ALARM.",
    input: obj({
      state: oneOf(["ALARM", "OK", "INSUFFICIENT_DATA"], "Alarm state.", "ALARM"),
      region,
    }),
    scope,
    run: async (a, ctx) => {
      const res = await ctx.cli<{ MetricAlarms?: JsonObject[] }>(
        ["cloudwatch", "describe-alarms", "--state-value", a.state, ...regionArgs(a, ctx.provider)],
        { parse: "json" },
      );
      return (res.MetricAlarms ?? []).map((m) =>
        pick(m, [
          "AlarmName",
          "StateValue",
          "StateReason",
          "StateUpdatedTimestamp",
          "MetricName",
          "Namespace",
        ]),
      );
    },
  }),
  tool({
    name: "aws_cost_by_service",
    title: "Cost by service",
    tier: "read",
    description:
      "Unblended cost grouped by service for the last N days (Cost Explorer; small per-request charge).",
    input: obj({ days: int("Look-back days.", { minimum: 1, maximum: 365, default: 30 }) }),
    scope,
    run: async (a, { cli }) => {
      const end = new Date();
      const start = new Date(end.getTime() - a.days * 86400000);
      const fmt = (d: Date) => d.toISOString().slice(0, 10);
      const res = await cli<CostResponse>(
        [
          "ce",
          "get-cost-and-usage",
          "--region",
          "us-east-1",
          "--time-period",
          `Start=${fmt(start)},End=${fmt(end)}`,
          "--granularity",
          "MONTHLY",
          "--metrics",
          "UnblendedCost",
          "--group-by",
          "Type=DIMENSION,Key=SERVICE",
        ],
        { parse: "json" },
      );
      const totals: Record<string, number> = {};
      for (const period of res.ResultsByTime ?? []) {
        for (const g of period.Groups ?? []) {
          const key = g.Keys[0] ?? "unknown";
          totals[key] = (totals[key] ?? 0) + Number(g.Metrics.UnblendedCost.Amount);
        }
      }
      return Object.entries(totals)
        .filter(([, v]) => v >= 0.01)
        .sort((x, y) => y[1] - x[1])
        .map(([svc, usd]) => ({ service: svc, usd: Math.round(usd * 100) / 100 }));
    },
  }),
  tool({
    name: "aws_cloudfront_distributions",
    title: "List or inspect CloudFront distributions",
    tier: "read",
    description:
      "List CloudFront distributions or inspect one distribution's ETag and default cache behavior function associations (omits origin custom headers).",
    input: obj({
      distributionId: cloudFrontDistributionId,
    }),
    scope,
    run: async (a, { cli }) => {
      if (a.distributionId) {
        const res = await cli<CloudFrontDistributionConfigResponse>(
          ["cloudfront", "get-distribution-config", "--id", a.distributionId],
          { parse: "json" },
        );
        const cfg = res.DistributionConfig;
        return {
          id: a.distributionId,
          etag: res.ETag,
          enabled: cfg?.Enabled,
          comment: cfg?.Comment,
          aliases: cfg?.Aliases?.Items ?? [],
          defaultRootObject: cfg?.DefaultRootObject,
          defaultCacheBehavior: {
            targetOriginId: cfg?.DefaultCacheBehavior?.TargetOriginId,
            viewerProtocolPolicy: cfg?.DefaultCacheBehavior?.ViewerProtocolPolicy,
            functionAssociations: cfg?.DefaultCacheBehavior?.FunctionAssociations?.Items ?? [],
            lambdaFunctionAssociations:
              cfg?.DefaultCacheBehavior?.LambdaFunctionAssociations?.Items ?? [],
          },
        };
      }
      const res = await cli<{ DistributionList?: { Items?: CloudFrontDistributionSummary[] } }>(
        ["cloudfront", "list-distributions"],
        { parse: "json" },
      );
      return (res.DistributionList?.Items ?? []).map((d) => ({
        id: d.Id,
        arn: d.ARN,
        domainName: d.DomainName,
        aliases: d.Aliases?.Items ?? [],
        status: d.Status,
        enabled: d.Enabled,
        comment: d.Comment,
        lastModified: d.LastModifiedTime,
        defaultBehaviorFunctions: d.DefaultCacheBehavior?.FunctionAssociations?.Items ?? [],
      }));
    },
  }),
  tool({
    name: "aws_cloudfront_functions",
    title: "List or describe CloudFront Functions",
    tier: "read",
    description:
      "List CloudFront Functions or describe one function's ARN, stage, runtime, and ETag for safe updates and publishing.",
    input: obj({
      name: cloudFrontFunctionName,
      stage: cloudFrontStage,
    }),
    scope,
    run: async (a, { cli }) => {
      if (a.name) {
        const args = ["cloudfront", "describe-function", "--name", a.name];
        if (a.stage) args.push("--stage", a.stage);
        const res = await cli<CloudFrontFunctionResponse>(args, { parse: "json" });
        const summary = res.FunctionSummary;
        return {
          name: summary?.Name ?? a.name,
          arn: summary?.FunctionMetadata?.FunctionARN,
          status: summary?.Status,
          stage: summary?.FunctionMetadata?.Stage,
          runtime: summary?.FunctionConfig?.Runtime,
          comment: summary?.FunctionConfig?.Comment,
          etag: res.ETag,
          createdTime: summary?.FunctionMetadata?.CreatedTime,
          lastModifiedTime: summary?.FunctionMetadata?.LastModifiedTime,
        };
      }
      const args = ["cloudfront", "list-functions"];
      if (a.stage) args.push("--stage", a.stage);
      const res = await cli<{ FunctionList?: { Items?: CloudFrontFunctionSummary[] } }>(args, {
        parse: "json",
      });
      return (res.FunctionList?.Items ?? []).map((f) => ({
        name: f.Name,
        arn: f.FunctionMetadata?.FunctionARN,
        status: f.Status,
        stage: f.FunctionMetadata?.Stage,
        runtime: f.FunctionConfig?.Runtime,
        comment: f.FunctionConfig?.Comment,
        lastModifiedTime: f.FunctionMetadata?.LastModifiedTime,
      }));
    },
  }),
  tool({
    name: "aws_readonly_call",
    title: "AWS read-only API call",
    tier: "read",
    description:
      "Generic read-only AWS CLI call for operations without a dedicated tool. Only describe-/list-/get-/lookup-/search-/head- operations; secret-returning operations are blocked and env values hidden.",
    input: obj(
      {
        service: str("CLI service name, e.g. 'rds', 'elbv2', 'route53'.", {
          pattern: "^[a-z0-9-]{2,40}$",
        }),
        operation: str("CLI operation, e.g. 'describe-db-instances'.", {
          pattern: "^[a-z0-9-]{3,80}$",
        }),
        params: freeform(
          'Request parameters in API shape (passed via --cli-input-json), e.g. {"DBInstanceIdentifier": "prod"}.',
        ),
        region,
      },
      ["service", "operation"],
    ),
    scope,
    run: async (a, ctx) => {
      if (!READ_OPERATION.test(a.operation)) {
        throw new ToolError(
          `"${a.operation}" is not a read operation. Use a dedicated write tool or ask the user.`,
        );
      }
      if (
        SECRET_OPERATIONS.some((re) => re.test(a.operation)) ||
        (a.service === "secretsmanager" && a.operation.startsWith("get-"))
      ) {
        throw new ToolError(
          `${a.service} ${a.operation} can return secret material and is blocked by policy.`,
        );
      }
      const args = [a.service, a.operation, ...regionArgs(a, ctx.provider)];
      if (a.params && Object.keys(a.params).length) {
        args.push("--cli-input-json", JSON.stringify(a.params));
      }
      return hideEnvValues(await ctx.cli(args));
    },
  }),

  tool({
    name: "aws_ecs_force_deploy",
    title: "Force new ECS deployment",
    tier: "write",
    description: "Restart an ECS service's tasks with the current task definition (rolling).",
    input: obj({ cluster, service, region }, ["cluster", "service"]),
    scope,
    summarize: (a) =>
      `force new deployment: ${a.cluster}/${a.service}${a.region ? ` (${a.region})` : ""}`,
    run: async (a, ctx) => {
      const res = await ctx.cli<{ service: JsonObject }>(
        [
          "ecs",
          "update-service",
          "--cluster",
          a.cluster,
          "--service",
          a.service,
          "--force-new-deployment",
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "json" },
      );
      return pick(res.service, ["serviceName", "desiredCount", "runningCount", "taskDefinition"]);
    },
  }),
  tool({
    name: "aws_ecs_scale",
    title: "Scale ECS service",
    tier: "write",
    description:
      "Set an ECS service's desired task count (0 is privileged-equivalent and refused).",
    input: obj(
      {
        cluster,
        service,
        desiredCount: int("Desired task count.", { minimum: 1, maximum: 100 }),
        region,
      },
      ["cluster", "service", "desiredCount"],
    ),
    scope,
    summarize: (a) => `${a.cluster}/${a.service} desiredCount → ${a.desiredCount}`,
    run: async (a, ctx) => {
      const res = await ctx.cli<{ service: JsonObject }>(
        [
          "ecs",
          "update-service",
          "--cluster",
          a.cluster,
          "--service",
          a.service,
          "--desired-count",
          String(a.desiredCount),
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "json" },
      );
      return pick(res.service, ["serviceName", "desiredCount", "runningCount"]);
    },
  }),
  tool({
    name: "aws_ec2_key_pair_import",
    title: "Import EC2 SSH public key pair",
    tier: "write",
    description:
      "Import an OpenSSH public key (inline `publicKey` or local `.pub` file via `publicKeyPath`) into EC2 as a key pair. Rejects private keys.",
    input: obj(
      {
        keyName: str("EC2 key pair name.", { pattern: "^[A-Za-z0-9._-]{1,128}$" }),
        publicKey: str("OpenSSH public key string (e.g. 'ssh-ed25519 AAAA...').", {
          minLength: 20,
          maxLength: 8192,
        }),
        publicKeyPath: str("Absolute path to a local OpenSSH `.pub` file.", {
          minLength: 5,
          maxLength: 1024,
        }),
        region,
      },
      ["keyName"],
    ),
    scope,
    summarize: (a) => `import EC2 key pair ${a.keyName}`,
    run: (a, ctx) => {
      if (!a.publicKey && !a.publicKeyPath) {
        throw new ToolError("Provide either `publicKey` or `publicKeyPath`.");
      }
      let material = a.publicKey?.trim() ?? "";
      if (!material && a.publicKeyPath) {
        if (!isAbsolute(a.publicKeyPath) || !a.publicKeyPath.endsWith(".pub")) {
          throw new ToolError("`publicKeyPath` must be an absolute path ending in `.pub`.");
        }
        material = readFileSync(a.publicKeyPath, "utf8").trim();
      }
      if (/PRIVATE KEY/i.test(material)) {
        throw new ToolError("Refusing to import a private key; provide an OpenSSH public key.");
      }
      if (
        !/^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-)\s+\S+/.test(material)
      ) {
        throw new ToolError("Invalid OpenSSH public key format.");
      }
      const b64 = Buffer.from(material, "utf8").toString("base64");
      return ctx.cli(
        [
          "ec2",
          "import-key-pair",
          "--key-name",
          a.keyName,
          "--public-key-material",
          b64,
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "json" },
      );
    },
  }),
  tool({
    name: "aws_ec2_run_instances",
    title: "Launch EC2 instance(s)",
    tier: "write",
    description:
      "Launch 1 to 4 EC2 instances (supports GPU/CPU types, SSH key pair, security groups, subnet, root EBS size, and tags).",
    input: obj(
      {
        imageId: str("AMI id (e.g. ami-0123456789abcdef0).", {
          pattern: "^ami-[0-9a-f]{8,17}$",
        }),
        instanceType: str("EC2 instance type (e.g. t3.small, g5.xlarge).", {
          pattern: "^[a-z0-9][a-z0-9.-]{1,40}$",
        }),
        keyName: str("EC2 SSH key pair name.", { pattern: "^[A-Za-z0-9._-]{1,128}$" }),
        securityGroupIds: list(
          str("Security group id.", { pattern: "^sg-[0-9a-f]{8,17}$" }),
          "Security group ids.",
          { minItems: 1, maxItems: 10 },
        ),
        subnetId: str("VPC subnet id.", { pattern: "^subnet-[0-9a-f]{8,17}$" }),
        volumeSizeGb: int("Root EBS volume size in GiB.", { minimum: 8, maximum: 2048 }),
        name: str("Optional Name tag for the launched instance(s).", {
          minLength: 1,
          maxLength: 128,
        }),
        tags: freeform("Optional additional EC2 tags as {Key: Value}."),
        count: int("Number of instances to launch (1 to 4).", {
          minimum: 1,
          maximum: 4,
          default: 1,
        }),
        region,
      },
      ["imageId", "instanceType"],
    ),
    scope,
    summarize: (a) =>
      `launch ${a.count ?? 1}x ${a.instanceType} (${a.imageId})${a.name ? ` "${a.name}"` : ""}${a.region ? ` in ${a.region}` : ""}`,
    run: async (a, ctx) => {
      const args = [
        "ec2",
        "run-instances",
        "--image-id",
        a.imageId,
        "--instance-type",
        a.instanceType,
        "--count",
        String(a.count ?? 1),
      ];
      if (a.keyName) args.push("--key-name", a.keyName);
      if (a.securityGroupIds?.length) args.push("--security-group-ids", ...a.securityGroupIds);
      if (a.subnetId) args.push("--subnet-id", a.subnetId);
      if (a.volumeSizeGb !== undefined) {
        args.push(
          "--block-device-mappings",
          JSON.stringify([
            {
              DeviceName: "/dev/sda1",
              Ebs: { VolumeSize: a.volumeSizeGb, VolumeType: "gp3", DeleteOnTermination: true },
            },
          ]),
        );
      }
      const tagMap: Record<string, string> = {};
      if (a.tags) {
        for (const [k, v] of Object.entries(a.tags)) tagMap[k] = String(v);
      }
      if (a.name) tagMap.Name = a.name;
      const tagEntries = Object.entries(tagMap).map(([Key, Value]) => ({ Key, Value }));
      if (tagEntries.length > 0) {
        args.push(
          "--tag-specifications",
          JSON.stringify([{ ResourceType: "instance", Tags: tagEntries }]),
        );
      }
      args.push(...regionArgs(a, ctx.provider));
      const res = await ctx.cli<{
        Instances?: Array<{
          InstanceId?: string;
          InstanceType?: string;
          State?: { Name?: string };
          Placement?: { AvailabilityZone?: string };
          PrivateIpAddress?: string;
          PublicIpAddress?: string;
          KeyName?: string;
        }>;
      }>(args, { parse: "json" });
      return (res.Instances ?? []).map((inst) => ({
        id: inst.InstanceId,
        type: inst.InstanceType,
        state: inst.State?.Name,
        az: inst.Placement?.AvailabilityZone,
        privateIp: inst.PrivateIpAddress ?? null,
        publicIp: inst.PublicIpAddress ?? null,
        keyName: inst.KeyName ?? null,
      }));
    },
  }),
  tool({
    name: "aws_ec2_start_instances",
    title: "Start EC2 instances",
    tier: "write",
    description: "Start stopped EC2 instances.",
    input: obj({ instanceIds, region }, ["instanceIds"]),
    scope,
    summarize: (a) => `start ${a.instanceIds.join(", ")}`,
    run: (a, ctx) =>
      ctx.cli(
        [
          "ec2",
          "start-instances",
          "--instance-ids",
          ...a.instanceIds,
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "json" },
      ),
  }),
  tool({
    name: "aws_cfn_create_change_set",
    title: "Create CloudFormation change set",
    tier: "write",
    description:
      "Create a change set for an existing stack reusing its template with new parameter values. Review with aws_readonly_call describe-change-set before executing.",
    input: obj(
      {
        stack: stackName,
        changeSetName,
        parameters: freeform(
          "Parameter overrides as {Key: Value}. Unlisted parameters keep their previous values.",
        ),
        region,
      },
      ["stack", "changeSetName"],
    ),
    scope,
    summarize: (a) =>
      `${a.stack}: change set ${a.changeSetName} ${JSON.stringify(a.parameters ?? {})}`,
    run: async (a, ctx) => {
      const r = regionArgs(a, ctx.provider);
      const res = await ctx.cli<{ Stacks?: CfnStack[] }>(
        ["cloudformation", "describe-stacks", "--stack-name", a.stack, ...r],
        { parse: "json" },
      );
      const stack = res.Stacks?.[0];
      if (!stack) throw new ToolError(`stack ${a.stack} not found`);
      const overrides = a.parameters ?? {};
      const params = (stack.Parameters ?? []).map((p) =>
        p.ParameterKey in overrides
          ? { ParameterKey: p.ParameterKey, ParameterValue: String(overrides[p.ParameterKey]) }
          : { ParameterKey: p.ParameterKey, UsePreviousValue: true },
      );
      const input = {
        StackName: a.stack,
        ChangeSetName: a.changeSetName,
        UsePreviousTemplate: true,
        Parameters: params,
        Capabilities: stack.Capabilities ?? [],
      };
      return ctx.cli(
        ["cloudformation", "create-change-set", "--cli-input-json", JSON.stringify(input), ...r],
        { parse: "json" },
      );
    },
  }),
  tool({
    name: "aws_cloudfront_function_upsert",
    title: "Create or update CloudFront Function",
    tier: "write",
    description:
      "Create or ETag-safely update a CloudFront Function (<= 10 KiB UTF-8, cloudfront-js-2.0 or cloudfront-js-1.0) and optionally publish it to LIVE. Requires user approval and typed confirm matching 'upsert:<name>'.",
    input: obj(
      {
        name: cloudFrontFunctionName,
        code: str(
          "JavaScript source code for the CloudFront Function (UTF-8, max 10 KiB / 10240 bytes).",
          { minLength: 1, maxLength: CLOUDFRONT_FUNCTION_MAX_BYTES },
        ),
        runtime: cloudFrontRuntime,
        comment: str("Optional function comment (max 128 chars; preserved on update if omitted).", {
          maxLength: 128,
        }),
        publish: bool("Publish the function from DEVELOPMENT to LIVE after create/update.", true),
        ifMatch: cloudFrontEtag,
        confirm: str('Typed confirmation string. Must equal "upsert:<name>" after user approval.', {
          minLength: 1,
          maxLength: 128,
        }),
      },
      ["name", "code", "confirm"],
    ),
    scope,
    summarize: (a) => {
      const runtime = a.runtime ?? "cloudfront-js-2.0";
      const bytes = typeof a.code === "string" ? Buffer.byteLength(a.code, "utf8") : 0;
      const pub = a.publish ?? true;
      return `upsert CloudFront Function ${a.name} (${runtime}, ${bytes} bytes${pub ? ", publish to LIVE" : ", DEVELOPMENT only"})`;
    },
    run: async (a, { cli }) => {
      assertTypedConfirm(a.confirm, `upsert:${a.name}`);
      const codeBytes = validateCloudFrontFunctionCode(a.code);

      let existing: CloudFrontFunctionResponse | undefined;
      try {
        existing = await cli<CloudFrontFunctionResponse>(
          ["cloudfront", "describe-function", "--name", a.name, "--stage", "DEVELOPMENT"],
          { parse: "json" },
        );
      } catch (err) {
        if (!isNoSuchFunctionError(err)) throw err;
      }

      if (!existing && a.ifMatch) {
        throw new ToolError(
          `Cannot apply ifMatch="${a.ifMatch}": CloudFront Function "${a.name}" does not exist.`,
        );
      }

      if (existing) {
        if (!existing.ETag) {
          throw new ToolError(
            `CloudFront describe-function for "${a.name}" did not return an ETag.`,
          );
        }
        if (a.ifMatch && existing.ETag !== a.ifMatch) {
          throw new ToolError(
            `ETag mismatch for CloudFront Function "${a.name}": expected "${a.ifMatch}", got "${existing.ETag}". Re-read the function before retrying.`,
          );
        }
      }

      const existingConfig = existing?.FunctionSummary?.FunctionConfig;
      const functionConfig: CloudFrontFunctionConfig = {
        Comment: a.comment ?? existingConfig?.Comment ?? "",
        Runtime: a.runtime,
      };
      const kvs = existingConfig?.KeyValueStoreAssociations;
      if (kvs && kvs.Quantity > 0 && kvs.Items?.length) {
        functionConfig.KeyValueStoreAssociations = kvs;
      }

      const action: "created" | "updated" = existing ? "updated" : "created";
      const written = await withTempFile("function.js", a.code, (codePath) => {
        const args = existing
          ? [
              "cloudfront",
              "update-function",
              "--name",
              a.name,
              "--if-match",
              a.ifMatch ?? existing.ETag ?? "",
              "--function-config",
              JSON.stringify(functionConfig),
              "--function-code",
              `fileb://${codePath}`,
            ]
          : [
              "cloudfront",
              "create-function",
              "--name",
              a.name,
              "--function-config",
              JSON.stringify(functionConfig),
              "--function-code",
              `fileb://${codePath}`,
            ];
        return cli<CloudFrontFunctionResponse>(args, { parse: "json" });
      });

      const etag = written.ETag;
      if (!etag) {
        throw new ToolError(
          `CloudFront ${action === "created" ? "create-function" : "update-function"} for "${a.name}" did not return an ETag.`,
        );
      }

      let finalSummary = written.FunctionSummary;
      if (a.publish) {
        const published = await cli<CloudFrontFunctionResponse>(
          ["cloudfront", "publish-function", "--name", a.name, "--if-match", etag],
          { parse: "json" },
        );
        finalSummary = published.FunctionSummary ?? finalSummary;
      }

      return {
        action,
        name: finalSummary?.Name ?? a.name,
        arn: finalSummary?.FunctionMetadata?.FunctionARN,
        runtime: finalSummary?.FunctionConfig?.Runtime ?? a.runtime,
        stage: finalSummary?.FunctionMetadata?.Stage ?? (a.publish ? "LIVE" : "DEVELOPMENT"),
        status: finalSummary?.Status,
        published: a.publish,
        etag,
        codeBytes,
      };
    },
  }),
  tool({
    name: "aws_cloudfront_function_publish",
    title: "Publish CloudFront Function to LIVE",
    tier: "write",
    description:
      "Publish an existing DEVELOPMENT CloudFront Function to LIVE with ETag concurrency protection. Requires user approval and typed confirm matching 'publish:<name>'.",
    input: obj(
      {
        name: cloudFrontFunctionName,
        ifMatch: cloudFrontEtag,
        confirm: str(
          'Typed confirmation string. Must equal "publish:<name>" after user approval.',
          { minLength: 1, maxLength: 128 },
        ),
      },
      ["name", "confirm"],
    ),
    scope,
    summarize: (a) => `publish CloudFront Function ${a.name} to LIVE`,
    run: async (a, { cli }) => {
      assertTypedConfirm(a.confirm, `publish:${a.name}`);
      const described = await cli<CloudFrontFunctionResponse>(
        ["cloudfront", "describe-function", "--name", a.name, "--stage", "DEVELOPMENT"],
        { parse: "json" },
      );
      if (!described.ETag) {
        throw new ToolError(`CloudFront describe-function for "${a.name}" did not return an ETag.`);
      }
      if (a.ifMatch && described.ETag !== a.ifMatch) {
        throw new ToolError(
          `ETag mismatch for CloudFront Function "${a.name}": expected "${a.ifMatch}", got "${described.ETag}". Re-read the function before retrying.`,
        );
      }
      const etag = a.ifMatch ?? described.ETag;
      const published = await cli<CloudFrontFunctionResponse>(
        ["cloudfront", "publish-function", "--name", a.name, "--if-match", etag],
        { parse: "json" },
      );
      const summary = published.FunctionSummary;
      return {
        name: summary?.Name ?? a.name,
        arn: summary?.FunctionMetadata?.FunctionARN,
        runtime: summary?.FunctionConfig?.Runtime,
        stage: summary?.FunctionMetadata?.Stage ?? "LIVE",
        status: summary?.Status,
        etag,
      };
    },
  }),
  tool({
    name: "aws_cloudfront_function_attach",
    title: "Attach CloudFront Function to distribution",
    tier: "write",
    description:
      "Attach a published CloudFront Function ARN to a distribution's DefaultCacheBehavior (viewer-request or viewer-response) via ETag-guarded get-distribution-config + update-distribution. Requires user approval and typed confirm matching 'attach:<distributionId>:<eventType>'.",
    input: obj(
      {
        distributionId: cloudFrontDistributionId,
        functionArn: cloudFrontFunctionArn,
        eventType: cloudFrontEventType,
        ifMatch: cloudFrontEtag,
        confirm: str(
          'Typed confirmation string. Must equal "attach:<distributionId>:<eventType>" after user approval.',
          { minLength: 1, maxLength: 128 },
        ),
      },
      ["distributionId", "functionArn", "eventType", "confirm"],
    ),
    scope,
    summarize: (a) => `attach ${a.functionArn} to CloudFront ${a.distributionId} (${a.eventType})`,
    run: async (a, { cli }) => {
      assertTypedConfirm(a.confirm, `attach:${a.distributionId}:${a.eventType}`);
      const current = await cli<CloudFrontDistributionConfigResponse>(
        ["cloudfront", "get-distribution-config", "--id", a.distributionId],
        { parse: "json" },
      );
      if (!current.ETag || !current.DistributionConfig) {
        throw new ToolError(
          `CloudFront get-distribution-config for "${a.distributionId}" did not return ETag and DistributionConfig.`,
        );
      }
      if (a.ifMatch && current.ETag !== a.ifMatch) {
        throw new ToolError(
          `ETag mismatch for distribution "${a.distributionId}": expected "${a.ifMatch}", got "${current.ETag}". Re-read the distribution config before retrying.`,
        );
      }
      const merged = attachFunctionToDistributionConfig(
        current.DistributionConfig,
        a.functionArn,
        a.eventType,
      );
      if (!merged.changed) {
        return {
          distributionId: a.distributionId,
          eventType: a.eventType,
          functionArn: a.functionArn,
          previousFunctionArn: merged.previousFunctionArn,
          changed: false,
          etag: current.ETag,
          functionAssociations: merged.functionAssociations,
        };
      }
      const updated = await withTempFile(
        "distribution-config.json",
        JSON.stringify(merged.updatedConfig),
        (configPath) =>
          cli<CloudFrontUpdateDistributionResponse>(
            [
              "cloudfront",
              "update-distribution",
              "--id",
              a.distributionId,
              "--if-match",
              current.ETag ?? "",
              "--distribution-config",
              `file://${configPath}`,
            ],
            { parse: "json" },
          ),
      );
      return {
        distributionId: a.distributionId,
        eventType: a.eventType,
        functionArn: a.functionArn,
        previousFunctionArn: merged.previousFunctionArn,
        changed: true,
        status: updated.Distribution?.Status,
        etag: updated.ETag,
        domainName: updated.Distribution?.DomainName,
        functionAssociations: merged.functionAssociations,
      };
    },
  }),
  tool({
    name: "aws_cloudfront_invalidation_create",
    title: "Create CloudFront cache invalidation",
    tier: "write",
    description:
      "Create a CloudFront cache invalidation for a validated distribution ID and bounded path list (1-50 paths, e.g. '/*' or '/assets/*'). Requires user approval and typed confirm matching 'invalidate:<distributionId>'.",
    input: obj(
      {
        distributionId: cloudFrontDistributionId,
        paths: list(
          cloudFrontInvalidationPath,
          "Paths to invalidate (1 to 50 paths; each must start with '/').",
          { minItems: 1, maxItems: CLOUDFRONT_INVALIDATION_MAX_PATHS },
        ),
        callerReference: str(
          "Optional unique caller reference for idempotency (defaults to an auto-generated UUID).",
          { pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" },
        ),
        confirm: str(
          'Typed confirmation string. Must equal "invalidate:<distributionId>" after user approval.',
          { minLength: 1, maxLength: 128 },
        ),
      },
      ["distributionId", "paths", "confirm"],
    ),
    scope,
    summarize: (a) => {
      const paths = Array.isArray(a.paths) ? a.paths : [];
      return `invalidate ${paths.length} path(s) on CloudFront ${a.distributionId}: ${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ", ..." : ""}`;
    },
    run: async (a, { cli }) => {
      assertTypedConfirm(a.confirm, `invalidate:${a.distributionId}`);
      const uniquePaths = validateInvalidationPaths(a.paths);
      const callerReference = a.callerReference ?? `ops-aws-${randomUUID()}`;
      const batch = {
        Paths: {
          Quantity: uniquePaths.length,
          Items: uniquePaths,
        },
        CallerReference: callerReference,
      };
      const res = await cli<CloudFrontInvalidationResponse>(
        [
          "cloudfront",
          "create-invalidation",
          "--distribution-id",
          a.distributionId,
          "--invalidation-batch",
          JSON.stringify(batch),
        ],
        { parse: "json" },
      );
      return {
        distributionId: a.distributionId,
        invalidationId: res.Invalidation?.Id,
        status: res.Invalidation?.Status,
        createTime: res.Invalidation?.CreateTime,
        callerReference,
        paths: uniquePaths,
        location: res.Location,
      };
    },
  }),

  tool({
    name: "aws_ec2_stop_instances",
    title: "Stop EC2 instances",
    tier: "privileged",
    description: "Stop running EC2 instances (outage for anything they serve).",
    input: obj({ instanceIds, region }, ["instanceIds"]),
    confirmHint: '"stop:<comma-separated instance ids in the given order>"',
    confirm: (a) => `stop:${a.instanceIds.join(",")}`,
    scope,
    summarize: (a) => `STOP ${a.instanceIds.join(", ")}`,
    run: (a, ctx) =>
      ctx.cli(
        [
          "ec2",
          "stop-instances",
          "--instance-ids",
          ...a.instanceIds,
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "json" },
      ),
  }),
  tool({
    name: "aws_ec2_terminate_instances",
    title: "Terminate EC2 instances",
    tier: "privileged",
    description:
      "Permanently terminate EC2 instances and stop compute billing. Unattached snapshots/data on ephemeral volumes are lost.",
    input: obj({ instanceIds, region }, ["instanceIds"]),
    confirmHint: '"terminate:<comma-separated instance ids in the given order>"',
    confirm: (a) => `terminate:${a.instanceIds.join(",")}`,
    scope,
    summarize: (a) => `TERMINATE ${a.instanceIds.join(", ")}`,
    run: (a, ctx) =>
      ctx.cli(
        [
          "ec2",
          "terminate-instances",
          "--instance-ids",
          ...a.instanceIds,
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "json" },
      ),
  }),
  tool({
    name: "aws_cfn_execute_change_set",
    title: "Execute CloudFormation change set",
    tier: "privileged",
    description: "Apply a reviewed change set to its stack.",
    input: obj({ stack: stackName, changeSetName, region }, ["stack", "changeSetName"]),
    confirmHint: '"<stack>:<change set name>"',
    confirm: (a) => `${a.stack}:${a.changeSetName}`,
    scope,
    summarize: (a) => `EXECUTE ${a.changeSetName} on ${a.stack}`,
    run: (a, ctx) =>
      ctx.cli(
        [
          "cloudformation",
          "execute-change-set",
          "--stack-name",
          a.stack,
          "--change-set-name",
          a.changeSetName,
          ...regionArgs(a, ctx.provider),
        ],
        { parse: "text" },
      ),
  }),
];

const aws = String.raw`\baws(\.exe)?\s+`;
const shellRules: ShellRule[] = [
  {
    id: "aws-s3-recursive-rm",
    decision: "deny",
    re: new RegExp(`${aws}s3\\s+(rm\\b.*--recursive|rb\\b)`, "i"),
    reason: "Recursive S3 deletes and bucket removal are not allowed from the agent.",
  },
  {
    id: "aws-terminate",
    decision: "deny",
    re: new RegExp(`${aws}ec2\\s+terminate-instances\\b`, "i"),
    reason: "Terminating instances is not allowed from the agent.",
  },
  {
    id: "aws-stack-delete",
    decision: "deny",
    re: new RegExp(`${aws}cloudformation\\s+delete-stack\\b`, "i"),
    reason: "Deleting CloudFormation stacks is not allowed from the agent.",
  },
  {
    id: "aws-db-delete",
    decision: "deny",
    re: new RegExp(`${aws}(rds|dynamodb|redshift|docdb|neptune)\\s+delete-`, "i"),
    reason: "Deleting databases/tables is not allowed from the agent.",
  },
  {
    id: "aws-iam-write",
    decision: "ask",
    re: new RegExp(
      `${aws}(iam|organizations|sso-admin)\\s+(create|delete|attach|detach|put|update|add|remove)-`,
      "i",
    ),
    reason: "Changing IAM / organization permissions.",
  },
  {
    id: "aws-secret-read",
    decision: "ask",
    re: new RegExp(
      `${aws}(secretsmanager\\s+get-secret-value|ssm\\s+get-parameters?\\b.*--with-decryption)`,
      "i",
    ),
    reason: "Reading secret values into the agent context.",
  },
  {
    id: "aws-delete",
    decision: "ask",
    re: new RegExp(`${aws}\\S+\\s+(delete|remove|deregister|terminate|purge)-`, "i"),
    reason: "Deleting AWS resources.",
  },
  {
    id: "aws-s3-rm",
    decision: "ask",
    re: new RegExp(`${aws}s3\\s+(rm|mv|sync\\b.*--delete)\\b`, "i"),
    reason: "Removing or overwriting S3 objects.",
  },
  {
    id: "aws-mutation",
    decision: "ask",
    re: new RegExp(
      `${aws}\\S+\\s+(create|update|put|modify|publish|stop|start|reboot|execute|invoke|run|attach|detach|authorize|revoke)-`,
      "i",
    ),
    reason: "Mutating AWS API call.",
  },
];

const provider: Provider = {
  id: "aws",
  displayName: "AWS",
  version: "1.0.0",
  bin: "aws",
  setup: [
    {
      bin: "aws",
      winget: "Amazon.AWSCLI",
      brew: "awscli",
      docs: "https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html",
    },
  ],
  onboarding: {
    whoami: "aws_whoami",
    signIn: {
      command: "aws configure sso",
      note: "creates an SSO profile; select it per tier with `--profile` in providers.aws.credentials, and renew with `aws sso login --profile <name>`",
    },
  },
  baseArgs: ["--output", "json", "--no-cli-pager"],
  baseEnv: { AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" },
  instructions: {
    read: "Read-only AWS access (EC2, S3 metadata, Lambda, CloudWatch, CloudFormation, ECS, CloudFront, Cost Explorer) plus a guarded generic read gateway.",
    write:
      "AWS write access (ECS, EC2, CloudFormation change sets, CloudFront Functions and invalidations). Every call requires user approval; CloudFront write tools and privileged tools require typed confirmation.",
  },
  tools,
  shellRules,
};

export default provider;
