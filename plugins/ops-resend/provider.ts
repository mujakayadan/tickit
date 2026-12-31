import {
  createResendApiKeyBlind,
  createResendDomain,
  getResendDomain,
  listResendApiKeys,
  listResendDomains,
  RESEND_KEY_PERMISSIONS,
  RESEND_REGIONS,
  resendStatus,
  verifyResendDomain,
} from "./client.ts";
import { assertBlindEnvFilePath } from "./lib/core/blind-secrets.ts";
import { absPath } from "./lib/core/paths.ts";
import { obj, oneOf, PATTERNS, str, tool } from "./lib/core/schema-helpers.ts";
import type { Provider } from "./lib/core/types.ts";

const domainId = str("Resend domain UUID.", { pattern: PATTERNS.uuid });
const domainName = str("Sender domain name (e.g. mail.example.com).", {
  minLength: 3,
  maxLength: 253,
  pattern: PATTERNS.hostname,
});

const tools = [
  tool({
    name: "resend_status",
    title: "Resend auth status",
    tier: "read",
    description:
      "Check live Resend API key readiness (RESEND_API_KEY env, ~/.ops/resend.env, or ~/.ops/resend.token) and API reachability. Never returns raw key material.",
    run: (_a, ctx) => resendStatus(ctx),
  }),
  tool({
    name: "resend_domain_list",
    title: "List Resend sender domains",
    tier: "read",
    description: "List Resend sender domains with verification status and region.",
    run: (_a, ctx) => listResendDomains(ctx),
  }),
  tool({
    name: "resend_domain_get",
    title: "Get Resend domain and DNS records",
    tier: "read",
    description:
      "Get a Resend sender domain's verification status and required SPF/DKIM DNS records.",
    input: obj({ domainId }, ["domainId"]),
    run: (a, ctx) => getResendDomain(a.domainId, ctx),
  }),
  tool({
    name: "resend_api_key_list",
    title: "List Resend API key metadata",
    tier: "read",
    description: "List Resend API key ids and names. Key secrets are never returned.",
    run: (_a, ctx) => listResendApiKeys(ctx),
  }),

  tool({
    name: "resend_domain_create",
    title: "Create Resend sender domain",
    tier: "write",
    description:
      "Register a sender domain in Resend and return the required DKIM/SPF DNS records to publish.",
    input: obj(
      {
        name: domainName,
        region: oneOf(RESEND_REGIONS, "Optional Resend sending region (default us-east-1)."),
        customReturnPath: str("Optional custom return-path subdomain (e.g. send).", {
          pattern: "^[A-Za-z0-9][A-Za-z0-9-]{0,62}$",
        }),
      },
      ["name"],
    ),
    summarize: (a) => `register Resend domain ${a.name}${a.region ? ` (${a.region})` : ""}`,
    run: (a, ctx) => createResendDomain(a, ctx),
  }),
  tool({
    name: "resend_domain_verify",
    title: "Verify Resend sender domain",
    tier: "write",
    description:
      "Trigger DNS verification for a Resend sender domain after publishing its records.",
    input: obj({ domainId }, ["domainId"]),
    summarize: (a) => `verify Resend domain ${a.domainId}`,
    run: (a, ctx) => verifyResendDomain(a.domainId, ctx),
  }),
  tool({
    name: "resend_api_key_create",
    title: "Create Resend API key with blind delivery",
    tier: "write",
    description:
      'Blindly mint a Resend API key (`sending_access` or `full_access`, optionally scoped to one `domainId`) and deliver the one-time token straight into a `0o600` `.env` file (`envFile`) and/or an unlocked Bitwarden login item (`bitwardenSave`). Never returns raw key material. Requires typed confirm matching "resend-key:<name>".',
    input: obj(
      {
        name: str("Human-readable name for the Resend API key.", {
          pattern: "^[A-Za-z0-9][A-Za-z0-9._ -]{0,49}$",
        }),
        permission: oneOf(
          RESEND_KEY_PERMISSIONS,
          "API key scope: 'sending_access' (recommended) or 'full_access'.",
          "sending_access",
        ),
        domainId,
        envFile: obj(
          {
            path: absPath(
              "Absolute path to target .env file (.env, .env.<suffix>, or <name>.env) written at 0o600.",
            ),
            envKey: str("Environment variable name to write (defaults to RESEND_API_KEY).", {
              pattern: "^[A-Za-z_][A-Za-z0-9_]{0,127}$",
              default: "RESEND_API_KEY",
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
          'Typed confirmation. Must equal "resend-key:<name>" after explicit user approval.',
          { minLength: 12, maxLength: 80 },
        ),
      },
      ["name", "confirm"],
    ),
    scope: (a, pcfg) => {
      if (a.envFile) {
        try {
          assertBlindEnvFilePath(a.envFile.path, pcfg.scope.allowedRoots, "resend");
        } catch (err) {
          return (err as Error).message;
        }
      }
      return undefined;
    },
    summarize: (a) => {
      const targets = [
        a.envFile ? `${a.envFile.path} (${a.envFile.envKey ?? "RESEND_API_KEY"})` : "",
        a.bitwardenSave ? `Bitwarden "${a.bitwardenSave.name}"` : "",
      ].filter(Boolean);
      return `create Resend API key "${a.name}" (${a.permission}${a.domainId ? `, domain ${a.domainId}` : ""}) → ${targets.join(" + ") || "(missing target)"}`;
    },
    run: (a, ctx) => createResendApiKeyBlind(a, ctx),
  }),
];

const provider: Provider = {
  id: "resend",
  displayName: "Resend",
  version: "1.0.0",
  bin: "node",
  onboarding: {
    status: "resend_status",
    skill: "resend-setup",
  },
  instructions: {
    read: "Read-only Resend access (API key readiness, sender domain status, required DKIM/SPF DNS records, and API key metadata without secrets).",
    write:
      "Resend write access (register sender domains, trigger DNS verification, and blindly mint domain-scoped API keys into .env or Bitwarden). Every call requires approval.",
  },
  tools,
};

export default provider;
