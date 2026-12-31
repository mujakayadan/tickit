import {
  assertEnvTargetPath,
  assertSecureNoteSourcePath,
  BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION,
  createLoginItem,
  getItemMetadata,
  getVaultStatus,
  getWhoami,
  importSecureNoteFromFile,
  injectEnv,
  listCollections,
  listFolders,
  rotateLoginPassword,
  searchItems,
  syncVault,
} from "./client.ts";
import { absPath } from "./lib/core/paths.ts";
import { bool, int, list, obj, oneOf, PATTERNS, str, tool } from "./lib/core/schema-helpers.ts";
import type { Provider, ShellRule } from "./lib/core/types.ts";

const uuid = (desc: string) => str(desc, { pattern: PATTERNS.uuid });
const itemRef = str("Bitwarden item UUID or unique search term.", {
  minLength: 1,
  maxLength: 200,
});
const envKey = str("Environment variable name (e.g. DATABASE_URL, API_KEY).", {
  pattern: "^[A-Za-z_][A-Za-z0-9_]{0,127}$",
});

const envMapping = obj(
  {
    envKey,
    itemId: itemRef,
    source: oneOf(
      ["password", "username", "totp", "notes", "field"],
      "Which field of the Bitwarden item to inject.",
      "password",
    ),
    fieldName: str("Custom field name when source is 'field'.", {
      minLength: 1,
      maxLength: 200,
    }),
  },
  ["envKey", "itemId"],
);

const tools = [
  tool({
    name: "bitwarden_status",
    title: "Bitwarden vault status",
    tier: "read",
    description:
      "Check Bitwarden CLI vault status (locked/unlocked/unauthenticated, serverUrl, lastSync, userEmail, sessionConfigured). Never returns BW_SESSION or secrets.",
    run: (_a, { cli }) => getVaultStatus(cli),
  }),
  tool({
    name: "bitwarden_whoami",
    title: "Current Bitwarden session",
    tier: "read",
    description:
      "Verify the Bitwarden CLI is logged in and unlocked via ~/.ops/bitwarden.session or BW_SESSION; returns safe account metadata or an actionable unlock hint.",
    run: (_a, { cli }) => getWhoami(cli),
  }),
  tool({
    name: "bitwarden_list_folders",
    title: "List vault folders",
    tier: "read",
    description: "List Bitwarden vault folders (id and name only).",
    input: obj({
      search: str("Optional substring filter on folder name.", { minLength: 1, maxLength: 100 }),
    }),
    run: (a, { cli }) => listFolders(cli, a.search),
  }),
  tool({
    name: "bitwarden_list_collections",
    title: "List organization collections",
    tier: "read",
    description: "List Bitwarden organization collections (id, organizationId, and name only).",
    input: obj({
      search: str("Optional substring filter on collection name.", {
        minLength: 1,
        maxLength: 100,
      }),
      organizationId: uuid("Optional organization UUID filter."),
    }),
    run: (a, { cli }) => listCollections(cli, a),
  }),
  tool({
    name: "bitwarden_search_items",
    title: "Search vault item metadata",
    tier: "read",
    description:
      "Search Bitwarden items and return metadata only (id, name, type, folderId, uris, username, custom field names). Passwords, TOTP seeds, notes, cards, identities, SSH keys, and hidden field values are stripped.",
    input: obj({
      search: str("Search query matching item name, username, or URI.", {
        minLength: 1,
        maxLength: 200,
      }),
      url: str("Filter login items by URL match.", { minLength: 1, maxLength: 500 }),
      folderId: str("Filter by folder UUID (or 'null' for items without a folder).", {
        pattern: "^(null|[0-9a-fA-F-]{8,64})$",
      }),
      collectionId: uuid("Filter by collection UUID."),
      organizationId: str("Filter by organization UUID (or 'notnull' for organization items).", {
        pattern: "^(notnull|[0-9a-fA-F-]{8,64})$",
      }),
      trash: bool("List items in the trash instead of active items.", false),
      limit: int("Maximum items to return.", { minimum: 1, maximum: 200, default: 50 }),
    }),
    run: (a, { cli }) => searchItems(cli, a),
  }),
  tool({
    name: "bitwarden_get_item_metadata",
    title: "Get item metadata",
    tier: "read",
    description:
      "Get non-secret metadata for one Bitwarden item (id, name, type, folderId, uris, username, custom field names). Passwords, TOTP seeds, notes, cards, identities, SSH keys, and custom field values are stripped.",
    input: obj({ id: itemRef }, ["id"]),
    run: (a, { cli }) => getItemMetadata(cli, a.id),
  }),

  tool({
    name: "bitwarden_sync",
    title: "Sync Bitwarden vault",
    tier: "write",
    description:
      "Pull the latest vault data from the Bitwarden server into the local CLI cache. Requires user approval.",
    input: obj({
      force: bool("Force a full sync from the Bitwarden server.", false),
    }),
    summarize: (a) => (a.force ? "force sync Bitwarden vault" : "sync Bitwarden vault"),
    run: (a, { cli }) => syncVault(cli, a.force),
  }),
  tool({
    name: "bitwarden_inject_env",
    title: "Inject secrets into .env file",
    tier: "write",
    description:
      "Blind secret broker: read mapped fields from Bitwarden in Node and merge into a target .env file (or an allowlisted Tickit provider credential file ~/.ops/{yarba,persona,inhouse}.env) with 0o600 permissions, preserving unrelated keys. Never returns secret values; requires user approval and typed confirm matching 'inject:<basename>'.",
    input: obj(
      {
        targetPath: absPath(
          "Absolute path to the target .env file (named .env, .env.<suffix>, or <name>.env, including ~/.ops/{yarba,persona,inhouse}.env).",
        ),
        mappings: list(envMapping, "Mappings from Bitwarden item fields to env variable names.", {
          minItems: 1,
          maxItems: 50,
        }),
        confirm: str(
          'Typed confirmation string. Must equal "inject:<target file basename>" (e.g. "inject:.env") after user approval.',
          { minLength: 8, maxLength: 128 },
        ),
      },
      ["targetPath", "mappings", "confirm"],
    ),
    scope: (a, pcfg) => {
      try {
        assertEnvTargetPath(a.targetPath, pcfg.scope.allowedRoots);
        return undefined;
      } catch (err) {
        return (err as Error).message;
      }
    },
    summarize: (a) =>
      `inject ${a.mappings.length} secret(s) (${a.mappings.map((m) => m.envKey).join(", ")}) into ${a.targetPath}`,
    run: (a, { cli, provider: pcfg }) => injectEnv(cli, a, pcfg),
  }),
  tool({
    name: "bitwarden_create_login",
    title: "Create login with generated password",
    tier: "write",
    description:
      "Blindly generate a high-entropy password in Node and save a new Bitwarden login item. Returns only created item id and metadata; never returns the generated password.",
    input: obj(
      {
        name: str("Display name for the new login item.", { minLength: 1, maxLength: 200 }),
        username: str("Optional username or email for the login.", { maxLength: 320 }),
        uris: list(str("Login URI / URL.", { minLength: 1, maxLength: 500 }), "Optional URIs.", {
          maxItems: 10,
        }),
        folderId: uuid("Optional folder UUID."),
        organizationId: uuid("Optional organization UUID."),
        collectionIds: list(uuid("Collection UUID."), "Optional collection UUIDs.", {
          maxItems: 20,
        }),
        length: int("Generated password length (20 to 128; default 32).", {
          minimum: 20,
          maximum: 128,
          default: 32,
        }),
        includeSymbols: bool("Include special characters in generated password.", true),
      },
      ["name"],
    ),
    summarize: (a) =>
      `create Bitwarden login "${a.name}"${a.username ? ` (${a.username})` : ""} with ${a.length}-char generated password`,
    run: (a, { cli }) => createLoginItem(cli, a),
  }),
  tool({
    name: "bitwarden_rotate_password",
    title: "Rotate login password",
    tier: "write",
    description:
      "Blindly generate a new high-entropy password in Node and update an existing Bitwarden login item. Returns only id and revision metadata; never returns old or new passwords. Requires approval and typed confirm matching 'rotate:<id>'.",
    input: obj(
      {
        id: uuid("Bitwarden login item UUID."),
        length: int("Generated password length (20 to 128; default 32).", {
          minimum: 20,
          maximum: 128,
          default: 32,
        }),
        includeSymbols: bool("Include special characters in generated password.", true),
        confirm: str(
          'Typed confirmation string. Must equal "rotate:<item UUID>" after user approval.',
          { minLength: 15, maxLength: 80 },
        ),
      },
      ["id", "confirm"],
    ),
    summarize: (a) => `rotate Bitwarden login password for ${a.id} (${a.length} chars)`,
    run: (a, { cli }) => rotateLoginPassword(cli, a),
  }),
  tool({
    name: "bitwarden_import_secure_note_from_file",
    title: "Blindly import local file as Secure Note",
    tier: "write",
    description:
      'Blindly read a protected local UTF-8 file (<= 64 KB, non-symlink, outside ~/.ops/) in Node and save it as a new Bitwarden Secure Note with duplicate prevention and read-back verification. Never returns or logs file contents. Requires typed confirm matching "import-note:<basename>".',
    input: obj(
      {
        name: str("Display name for the new Bitwarden Secure Note.", {
          minLength: 1,
          maxLength: 200,
        }),
        sourcePath: absPath("Absolute path to the local UTF-8 file to import blindly."),
        folderId: uuid("Optional folder UUID."),
        organizationId: uuid("Optional organization UUID."),
        collectionIds: list(uuid("Collection UUID."), "Optional collection UUIDs.", {
          maxItems: 20,
        }),
        allowDuplicate: bool(
          "Allow creating a second item with the same name if one already exists (default false).",
          false,
        ),
        confirm: str(
          'Typed confirmation string. Must equal "import-note:<source file basename>" after user approval.',
          { minLength: 13, maxLength: 200 },
        ),
      },
      ["name", "sourcePath", "confirm"],
    ),
    scope: (a, pcfg) => {
      try {
        assertSecureNoteSourcePath(a.sourcePath, pcfg.scope.allowedRoots);
        return undefined;
      } catch (err) {
        return (err as Error).message;
      }
    },
    summarize: (a) =>
      `blindly import "${a.sourcePath}" into Bitwarden Secure Note "${a.name}"${a.allowDuplicate ? " (allowDuplicate)" : ""}`,
    run: (a, { cli, provider: pcfg }) => importSecureNoteFromFile(cli, a, pcfg),
  }),
];

const bwCmd = String.raw`\bbw(?:\.exe|\.cmd|\.ps1)?(?:\s+(?:--?(?:pretty|raw|response|cleanexit|quiet|nointeraction)|--session(?:=|\s+)\S+))*\s+`;
const shellRules: ShellRule[] = [
  {
    id: "bw-session-arg",
    decision: "deny",
    re: /\bbw(?:\.exe|\.cmd|\.ps1)?\b[^;&|]*--session(?:=|\s+)\S+/i,
    reason:
      "Passing --session on the command line exposes BW_SESSION in process listings and logs. Use the host BW_SESSION environment variable.",
  },
  {
    id: "bw-get-secret",
    decision: "deny",
    re: new RegExp(
      `${bwCmd}get\\s+(?:password|totp|notes|exposed|exposure|item|attachment)\\b`,
      "i",
    ),
    reason:
      "Reading Bitwarden item secrets in the shell prints credentials into agent context. Use bitwarden_get_item_metadata or bitwarden_inject_env.",
  },
  {
    id: "bw-list-items",
    decision: "deny",
    re: new RegExp(`${bwCmd}list\\s+items\\b`, "i"),
    reason:
      "`bw list items` prints plaintext passwords, TOTP seeds, and notes into agent context. Use bitwarden_search_items for metadata-only search.",
  },
  {
    id: "bw-export",
    decision: "deny",
    re: new RegExp(`${bwCmd}export\\b`, "i"),
    reason: "Exporting the Bitwarden vault exposes all credentials in plaintext.",
  },
  {
    id: "bw-unlock-raw",
    decision: "deny",
    re: new RegExp(
      `(?:${bwCmd}(?:unlock|login)\\b[^;&|]*--raw\\b|\\bbw(?:\\.exe|\\.cmd|\\.ps1)?\\b[^;&|]*--raw\\b[^;&|]*\\b(?:unlock|login)\\b)`,
      "i",
    ),
    reason:
      "Printing a raw BW_SESSION key exposes vault access in agent context. Have the user unlock in their own terminal.",
  },
  {
    id: "bw-serve",
    decision: "deny",
    re: new RegExp(`${bwCmd}serve\\b`, "i"),
    reason: "Starting `bw serve` exposes an unauthenticated local HTTP API for the unlocked vault.",
  },
  {
    id: "bw-mutate",
    decision: "ask",
    re: new RegExp(
      `${bwCmd}(?:create|edit|delete|restore|move|share|archive|send|sync|config|lock|unlock|login|logout)\\b`,
      "i",
    ),
    reason: "Mutating Bitwarden vault state or session state requires user approval.",
  },
];

const provider: Provider = {
  id: "bitwarden",
  displayName: "Bitwarden",
  version: "0.1.0",
  bin: "bw",
  baseArgs: ["--nointeraction"],
  baseEnv: { NO_COLOR: "1" },
  cliAbortPatterns: [
    {
      re: /Master password:|Email address:/i,
      message: `Bitwarden CLI prompted interactively (vault locked or unauthenticated). ${BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION} (Run \`bw login\` first if unauthenticated.)`,
    },
  ],
  setup: [
    {
      bin: "bw",
      pnpm: "@bitwarden/cli",
      winget: "Bitwarden.CLI",
      brew: "bitwarden-cli",
      docs: "https://bitwarden.com/help/cli/",
    },
  ],
  onboarding: {
    whoami: "bitwarden_whoami",
    signIn: {
      command: "ops bitwarden unlock",
      note: "unlocks the vault in your terminal and saves to ~/.ops/bitwarden.session (mode 0600, takes effect immediately with no restart; never pass master password or BW_SESSION to MCP tools)",
    },
    skill: "bitwarden-setup",
  },
  instructions: {
    read: "Metadata-only Bitwarden vault access (status, folders, collections, item search/metadata). Passwords, TOTP seeds, notes, cards, identities, SSH keys, and custom field values are stripped. Reads ~/.ops/bitwarden.session (from `ops bitwarden unlock`) or host BW_SESSION live per tool call with no restart needed. When a call reports a locked vault or missing/expired session, do not abandon the task: ask the user directly in-flow to run `ops bitwarden unlock` in their terminal (writes ~/.ops/bitwarden.session at mode 0600) and retry immediately once they confirm.",
    write:
      "Blind Bitwarden secret broker (sync, create login with generated password, rotate login password, inject secrets into .env files with 0o600 permissions). Plaintext secrets are never returned. Every call requires user approval; inject_env and rotate_password also require typed confirmation. If the vault is locked, ask the user in-flow to run `ops bitwarden unlock` in their terminal and retry on the next call with zero restart.",
  },
  tools,
  shellRules,
};

export default provider;
