import { pick, ToolError } from "./lib/core/schema-helpers.ts";
import type { JsonObject, ProviderConfig, ToolContext } from "./lib/core/types.ts";

export const DNS_RECORD_TYPES = [
  "A",
  "AAAA",
  "ALIAS",
  "CAA",
  "CNAME",
  "HTTPS",
  "MX",
  "NS",
  "SRV",
  "TXT",
] as const;

export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

const REGISTRAR_SEARCH_URL = "https://api.vercel.com/v1/registrar/domains/search";
const REGISTRAR_TIMEOUT_MS = 15_000;
const MAX_AVAILABILITY_DOMAINS = 50;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const RECORD_NAME_RE =
  /^(?:\*|[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/i;
const RECORD_ID_RE = /^rec_[A-Za-z0-9]{6,64}$/;

export interface DnsSrvInput {
  priority: number;
  weight: number;
  port: number;
  target: string;
}

export interface DnsHttpsInput {
  priority: number;
  target: string;
  params?: string | undefined;
}

interface RegistrarSearchEntry {
  domain?: string;
  available?: boolean;
  years?: number;
  price?: number | string;
  renewalPrice?: number | string;
  premium?: boolean;
}

interface RawDnsRecord extends JsonObject {
  id?: string;
  uid?: string;
  slug?: string;
  name?: string;
  type?: string;
  value?: string;
  ttl?: number;
  mxPriority?: number;
  priority?: number;
  srv?: JsonObject;
  https?: JsonObject;
  comment?: string;
  creator?: string;
  created?: number;
  createdAt?: number;
  updated?: number;
  updatedAt?: number;
}

function scopeCliArgs(pcfg: ProviderConfig): string[] {
  return pcfg.scope.teamId ? ["--scope", pcfg.scope.teamId] : [];
}

function buildApiPath(
  path: string,
  pcfg: ProviderConfig,
  query: Record<string, string | number | undefined> = {},
): string {
  const params = new URLSearchParams();
  const merged = pcfg.scope.teamId ? { ...query, teamId: pcfg.scope.teamId } : query;
  for (const [key, val] of Object.entries(merged)) {
    if (val !== undefined && val !== "") params.set(key, String(val));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

function apiMutate<T>(
  ctx: ToolContext,
  method: "POST" | "PATCH",
  path: string,
  body: Record<string, unknown>,
): Promise<T> {
  const fullPath = buildApiPath(path, ctx.provider);
  return ctx.cli<T>(["api", fullPath, "-X", method, "--input", "-", "--raw"], {
    input: JSON.stringify(body),
    parse: "json",
  });
}

export function assertValidDomainName(raw: string, field = "domain"): string {
  const normalized = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized.length > 253 || !DOMAIN_RE.test(normalized)) {
    throw new ToolError(
      `${field} must be a valid domain name (for example, "example.com"), got "${raw}".`,
    );
  }
  return normalized;
}

export function normalizeDnsRecordName(raw: string): string {
  const trimmed = raw.trim().replace(/\.$/, "");
  if (trimmed === "" || trimmed === "@") return "";
  if (
    trimmed.length > 253 ||
    trimmed.startsWith("-") ||
    trimmed.includes("..") ||
    !RECORD_NAME_RE.test(trimmed)
  ) {
    throw new ToolError(
      `name must be '@' (or '' for apex) or a valid relative record name (for example, 'api', '_dmarc', or '*.preview'), got "${raw}".`,
    );
  }
  return trimmed;
}

export function assertValidRecordId(raw: string): string {
  const trimmed = raw.trim();
  if (!RECORD_ID_RE.test(trimmed)) {
    throw new ToolError(`recordId must match rec_<id>, got "${raw}".`);
  }
  return trimmed;
}

function compactDnsRecord(r: RawDnsRecord) {
  return {
    id: r.id ?? r.uid,
    name: r.name ?? "",
    type: r.type,
    ...(r.value !== undefined ? { value: r.value } : {}),
    ...(r.ttl !== undefined ? { ttl: r.ttl } : {}),
    ...(r.mxPriority !== undefined
      ? { mxPriority: r.mxPriority }
      : r.priority !== undefined
        ? { mxPriority: r.priority }
        : {}),
    ...(r.srv !== undefined ? { srv: r.srv } : {}),
    ...(r.https !== undefined ? { https: r.https } : {}),
    ...(r.comment !== undefined && r.comment !== "" ? { comment: r.comment } : {}),
    ...pick(r, ["creator"]),
    createdAt: r.createdAt ?? r.created,
    updatedAt: r.updatedAt ?? r.updated,
  };
}

export async function checkDomainAvailability(
  domains: readonly string[],
  deps: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
) {
  if (domains.length < 1 || domains.length > MAX_AVAILABILITY_DOMAINS) {
    throw new ToolError(`domains must contain between 1 and ${MAX_AVAILABILITY_DOMAINS} items.`);
  }
  const uniqueDomains: string[] = [];
  const seen = new Set<string>();
  for (const item of domains) {
    const normalized = assertValidDomainName(item, "domains[]");
    if (!seen.has(normalized)) {
      seen.add(normalized);
      uniqueDomains.push(normalized);
    }
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? REGISTRAR_TIMEOUT_MS;
  let res: Response;
  try {
    res = await fetchImpl(REGISTRAR_SEARCH_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({ domains: uniqueDomains }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new ToolError(
      `Vercel Registrar availability lookup failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const rawText = await res.text();
  if (!res.ok) {
    throw new ToolError(
      `Vercel Registrar availability lookup returned HTTP ${res.status}: ${rawText.slice(0, 300).trim() || res.statusText}`,
    );
  }

  let parsed: { results?: RegistrarSearchEntry[] };
  try {
    parsed = JSON.parse(rawText) as { results?: RegistrarSearchEntry[] };
  } catch {
    throw new ToolError("Vercel Registrar availability lookup returned invalid JSON.");
  }

  const byDomain = new Map<string, RegistrarSearchEntry>();
  for (const entry of parsed.results ?? []) {
    if (typeof entry.domain === "string") {
      byDomain.set(entry.domain.trim().toLowerCase(), entry);
    }
  }

  const results = uniqueDomains.map((domain) => {
    const entry = byDomain.get(domain);
    const available = Boolean(entry?.available);
    return {
      domain,
      available,
      ...(entry?.years !== undefined ? { years: entry.years } : {}),
      ...(entry?.price !== undefined ? { price: entry.price, currency: "USD" } : {}),
      ...(entry?.renewalPrice !== undefined ? { renewalPrice: entry.renewalPrice } : {}),
      ...(entry?.premium !== undefined ? { premium: entry.premium } : {}),
    };
  });

  return {
    count: results.length,
    results,
    note: "Prices are USD quotes for the returned term (years); available: false means unavailable or availability could not be confirmed.",
  };
}

export interface ListDnsRecordsInput {
  domain: string;
  type?: DnsRecordType | undefined;
  name?: string | undefined;
  limit?: number | undefined;
  since?: number | undefined;
  until?: number | undefined;
}

export async function listDnsRecords(
  input: ListDnsRecordsInput,
  ctx: ToolContext,
  apiGetFn: <T>(
    ctx: ToolContext,
    path: string,
    query?: Record<string, string | number | undefined>,
  ) => Promise<T>,
) {
  const domain = assertValidDomainName(input.domain);
  const nameFilter =
    input.name !== undefined ? normalizeDnsRecordName(input.name).toLowerCase() : undefined;
  const res = await apiGetFn<{ records?: RawDnsRecord[]; pagination?: JsonObject }>(
    ctx,
    `/v5/domains/${encodeURIComponent(domain)}/records`,
    {
      limit: input.limit ?? 100,
      since: input.since,
      until: input.until,
    },
  );

  const records = (res.records ?? [])
    .filter((r) => !input.type || r.type === input.type)
    .filter((r) => nameFilter === undefined || (r.name ?? "").toLowerCase() === nameFilter)
    .map(compactDnsRecord);

  return {
    domain,
    count: records.length,
    records,
    ...(res.pagination ? { pagination: res.pagination } : {}),
  };
}

export interface CreateDnsRecordInput {
  domain: string;
  type: DnsRecordType;
  name: string;
  value?: string | undefined;
  ttl?: number | undefined;
  mxPriority?: number | undefined;
  srv?: DnsSrvInput | undefined;
  https?: DnsHttpsInput | undefined;
  comment?: string | undefined;
}

function validateRecordTypeFields(input: {
  type: DnsRecordType;
  value?: string | undefined;
  mxPriority?: number | undefined;
  srv?: DnsSrvInput | undefined;
  https?: DnsHttpsInput | undefined;
}): void {
  const { type, value, mxPriority, srv, https } = input;
  if (type === "SRV") {
    if (!srv) {
      throw new ToolError("SRV records require `srv` ({ priority, weight, port, target }).");
    }
    if (value !== undefined || mxPriority !== undefined || https !== undefined) {
      throw new ToolError(
        "SRV records accept `srv` only (do not pass `value`, `mxPriority`, or `https`).",
      );
    }
    return;
  }
  if (type === "HTTPS") {
    if (!https) {
      throw new ToolError("HTTPS records require `https` ({ priority, target, params? }).");
    }
    if (value !== undefined || mxPriority !== undefined || srv !== undefined) {
      throw new ToolError(
        "HTTPS records accept `https` only (do not pass `value`, `mxPriority`, or `srv`).",
      );
    }
    return;
  }
  if (srv !== undefined || https !== undefined) {
    throw new ToolError(
      `\`srv\` and \`https\` are only valid for SRV and HTTPS records (got ${type}).`,
    );
  }
  if (!value || value.trim() === "") {
    throw new ToolError(`${type} records require a non-empty \`value\`.`);
  }
  if (type === "MX") {
    if (mxPriority === undefined) {
      throw new ToolError("MX records require `mxPriority` (0..65535).");
    }
    return;
  }
  if (mxPriority !== undefined) {
    throw new ToolError(`\`mxPriority\` is only valid for MX records (got ${type}).`);
  }
}

export async function createDnsRecord(input: CreateDnsRecordInput, ctx: ToolContext) {
  const domain = assertValidDomainName(input.domain);
  const name = normalizeDnsRecordName(input.name);
  validateRecordTypeFields(input);

  const ttl = input.ttl ?? 60;
  const body: Record<string, unknown> = {
    name,
    type: input.type,
    ttl,
  };
  if (input.value !== undefined) body.value = input.value;
  if (input.mxPriority !== undefined) body.mxPriority = input.mxPriority;
  if (input.srv !== undefined) {
    body.srv = {
      priority: input.srv.priority,
      weight: input.srv.weight,
      port: input.srv.port,
      target: input.srv.target.trim(),
    };
  }
  if (input.https !== undefined) {
    body.https = {
      priority: input.https.priority,
      target: input.https.target.trim(),
      ...(input.https.params !== undefined ? { params: input.https.params } : {}),
    };
  }
  if (input.comment !== undefined && input.comment !== "") {
    body.comment = input.comment;
  }

  const res = await apiMutate<{ uid?: string; id?: string; updated?: number }>(
    ctx,
    "POST",
    `/v2/domains/${encodeURIComponent(domain)}/records`,
    body,
  );

  return {
    domain,
    recordId: res.uid ?? res.id,
    name,
    type: input.type,
    ...(input.value !== undefined ? { value: input.value } : {}),
    ...(input.mxPriority !== undefined ? { mxPriority: input.mxPriority } : {}),
    ...(input.srv !== undefined ? { srv: body.srv } : {}),
    ...(input.https !== undefined ? { https: body.https } : {}),
    ttl,
    ...(input.comment ? { comment: input.comment } : {}),
  };
}

export interface UpdateDnsRecordInput {
  recordId: string;
  name?: string | undefined;
  type?: DnsRecordType | undefined;
  value?: string | undefined;
  ttl?: number | undefined;
  mxPriority?: number | undefined;
  srv?: DnsSrvInput | undefined;
  https?: DnsHttpsInput | undefined;
  comment?: string | undefined;
}

export async function updateDnsRecord(input: UpdateDnsRecordInput, ctx: ToolContext) {
  const recordId = assertValidRecordId(input.recordId);
  const body: Record<string, unknown> = {};

  if (input.name !== undefined) body.name = normalizeDnsRecordName(input.name);
  if (input.type !== undefined) body.type = input.type;
  if (input.value !== undefined) {
    if (input.value.trim() === "") throw new ToolError("value must not be empty when provided.");
    body.value = input.value;
  }
  if (input.ttl !== undefined) body.ttl = input.ttl;
  if (input.mxPriority !== undefined) body.mxPriority = input.mxPriority;
  if (input.srv !== undefined) {
    body.srv = {
      priority: input.srv.priority,
      weight: input.srv.weight,
      port: input.srv.port,
      target: input.srv.target.trim(),
    };
  }
  if (input.https !== undefined) {
    body.https = {
      priority: input.https.priority,
      target: input.https.target.trim(),
      ...(input.https.params !== undefined ? { params: input.https.params } : {}),
    };
  }
  if (input.comment !== undefined) body.comment = input.comment;

  if (Object.keys(body).length === 0) {
    throw new ToolError(
      "Provide at least one field to update (name, type, value, ttl, mxPriority, srv, https, or comment).",
    );
  }
  if (input.type === "SRV" && (input.https !== undefined || input.mxPriority !== undefined)) {
    throw new ToolError("SRV updates cannot include `https` or `mxPriority`.");
  }
  if (input.type === "HTTPS" && (input.srv !== undefined || input.mxPriority !== undefined)) {
    throw new ToolError("HTTPS updates cannot include `srv` or `mxPriority`.");
  }

  const res = await apiMutate<RawDnsRecord>(
    ctx,
    "PATCH",
    `/v1/domains/records/${encodeURIComponent(recordId)}`,
    body,
  );
  return compactDnsRecord({ ...res, id: res.id ?? res.uid ?? recordId });
}

export async function deleteDnsRecord(
  input: { domain: string; recordId: string },
  ctx: ToolContext,
) {
  const domain = assertValidDomainName(input.domain);
  const recordId = assertValidRecordId(input.recordId);
  const scopeArgs = scopeCliArgs(ctx.provider);

  const inspected = await ctx.cli<JsonObject>(
    ["dns", "inspect", recordId, "--json", ...scopeArgs],
    { parse: "json" },
  );
  const inspectedDomain =
    typeof inspected?.domain === "string"
      ? inspected.domain.trim().toLowerCase().replace(/\.$/, "")
      : undefined;
  if (inspectedDomain && inspectedDomain !== domain) {
    throw new ToolError(
      `DNS record ${recordId} belongs to domain "${inspectedDomain}", not "${domain}".`,
    );
  }

  await ctx.cli(["dns", "remove", recordId, "--confirm-name", recordId, ...scopeArgs], {
    parse: "text",
  });
  return { deleted: true, domain, recordId };
}
