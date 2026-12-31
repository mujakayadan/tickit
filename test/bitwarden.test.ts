import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, it } from "vitest";
import { deepMerge, loadConfig } from "../packages/core/config.ts";
import { callTool, toolsForTier } from "../packages/core/mcp-server.ts";
import { evaluateShell } from "../packages/core/policy.ts";
import type { Cli, Config, ProviderConfig, ToolContext } from "../packages/core/types.ts";
import {
  assertEnvTargetPath,
  assertSessionEnv,
  BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION,
  type BwItemRaw,
  type BwStatusRaw,
  clearBitwardenSession,
  encodeBwPayload,
  extractSecretField,
  formatEnvValue,
  generateHighEntropyPassword,
  getItemMetadata,
  getVaultStatus,
  getWhoami,
  hasSessionEnv,
  injectEnv,
  mergeEnvContent,
  resolveBitwardenSession,
  sanitizeItemMetadata,
  sanitizeStatus,
  searchItems,
  writeBitwardenSession,
} from "../plugins/ops-bitwarden/client.ts";
import { ToolError } from "../plugins/ops-bitwarden/lib/core/schema-helpers.ts";
import bitwarden from "../plugins/ops-bitwarden/provider.ts";
import { normalizeCommand } from "../plugins/ops-core/hooks/guardrails.ts";
import { formatBitwardenStatusReport } from "../scripts/ops.ts";

const ITEM_ID = "11111111-2222-3333-4444-555555555555";
const ITEM_ID_2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const FOLDER_ID = "66666666-7777-8888-9999-000000000000";
const ORG_ID = "99999999-8888-7777-6666-555555555555";
const COLLECTION_ID = "cccccccc-dddd-eeee-ffff-111111111111";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "ops-bw-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      rmSync(dir, { recursive: true, force: true });
    });
}

async function withEnv<T>(
  patch: Record<string, string | undefined>,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(patch)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function makeConfig(allowedRoots?: string[]): Config {
  return deepMerge(loadConfig(), {
    providers: {
      bitwarden: allowedRoots ? { scope: { allowedRoots } } : {},
    },
  }) as Config;
}

function makeProviderConfig(allowedRoots?: string[]): ProviderConfig {
  return {
    allowPrivileged: false,
    credentials: { read: { env: {}, args: [] }, write: { env: {}, args: [] } },
    scope: allowedRoots ? { allowedRoots } : {},
  };
}

function makeFullSecretItem(overrides: Partial<BwItemRaw> = {}): BwItemRaw {
  return {
    id: ITEM_ID,
    organizationId: ORG_ID,
    folderId: FOLDER_ID,
    type: 1,
    reprompt: 0,
    name: "prod-database",
    notes: "TOP_SECRET_RECOVERY_NOTE_998877",
    favorite: true,
    creationDate: "2026-01-01T00:00:00.000Z",
    revisionDate: "2026-02-01T00:00:00.000Z",
    deletedDate: null,
    collectionIds: [COLLECTION_ID],
    login: {
      username: "svc-prod",
      password: "SUPER_SECRET_PASSWORD_123!",
      totp: "JBSWY3DPEHPK3PXP_SECRET_TOTP",
      passwordRevisionDate: "2026-02-01T00:00:00.000Z",
      uris: [{ match: 0, uri: "https://db.example.internal" }],
    },
    fields: [
      { name: "API_KEY", value: "HIDDEN_API_KEY_SECRET_456", type: 1 },
      { name: "PUBLIC_REGION", value: "TEXT_FIELD_SECRET_789", type: 0 },
      { name: "IS_ROTATED", value: "BOOLEAN_FIELD_SECRET_000", type: 2 },
      { name: "LINKED_USER", value: "LINKED_FIELD_SECRET_111", type: 3 },
    ],
    card: {
      cardholderName: "Card Holder",
      number: "4111111111119999",
      expMonth: "12",
      expYear: "2030",
      code: "999",
    },
    identity: {
      firstName: "Jane",
      lastName: "Doe",
      ssn: "123-45-6789",
      passportNumber: "PASSPORT_SECRET_999",
    },
    sshKey: {
      privateKey:
        "-----BEGIN OPENSSH PRIVATE KEY-----\nPRIVATE_SSH_KEY_MATERIAL\n-----END OPENSSH PRIVATE KEY-----",
      publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest",
      keyFingerprint: "SHA256:test",
    },
    passwordHistory: [
      { password: "OLD_PASSWORD_HISTORY_SECRET", lastUsedDate: "2025-12-01T00:00:00.000Z" },
    ],
    ...overrides,
  };
}

const ALL_SECRET_SENTINELS = [
  "SUPER_SECRET_PASSWORD_123!",
  "JBSWY3DPEHPK3PXP_SECRET_TOTP",
  "TOP_SECRET_RECOVERY_NOTE_998877",
  "HIDDEN_API_KEY_SECRET_456",
  "TEXT_FIELD_SECRET_789",
  "BOOLEAN_FIELD_SECRET_000",
  "LINKED_FIELD_SECRET_111",
  "4111111111119999",
  "123-45-6789",
  "PASSPORT_SECRET_999",
  "PRIVATE_SSH_KEY_MATERIAL",
  "OLD_PASSWORD_HISTORY_SECRET",
  "BW_SESSION_SENTINEL_XYZ",
];

function assertNoSecretsInOutput(output: unknown, extraSecrets: string[] = []): void {
  const serialized = JSON.stringify(output);
  for (const secret of [...ALL_SECRET_SENTINELS, ...extraSecrets]) {
    assert.equal(
      serialized.includes(secret),
      false,
      `Output unexpectedly contained secret sentinel "${secret}"`,
    );
  }
}

describe("ops-bitwarden read tools strip all secrets", () => {
  it("sanitizeItemMetadata strips password, totp, notes, card, identity, sshKey, passwordHistory, and field values", () => {
    const raw = makeFullSecretItem();
    const meta = sanitizeItemMetadata(raw);

    assert.deepEqual(meta, {
      id: ITEM_ID,
      name: "prod-database",
      type: 1,
      typeName: "login",
      folderId: FOLDER_ID,
      organizationId: ORG_ID,
      collectionIds: [COLLECTION_ID],
      username: "svc-prod",
      uris: ["https://db.example.internal"],
      customFields: [
        { name: "API_KEY", type: "hidden" },
        { name: "PUBLIC_REGION", type: "text" },
        { name: "IS_ROTATED", type: "boolean" },
        { name: "LINKED_USER", type: "linked" },
      ],
      favorite: true,
      hasPassword: true,
      hasTotp: true,
      hasNotes: true,
      creationDate: "2026-01-01T00:00:00.000Z",
      revisionDate: "2026-02-01T00:00:00.000Z",
      deletedDate: null,
    });
    assertNoSecretsInOutput(meta);

    const rawRecord = meta as unknown as Record<string, unknown>;
    for (const forbidden of [
      "login",
      "password",
      "totp",
      "notes",
      "card",
      "identity",
      "sshKey",
      "passwordHistory",
      "fields",
    ]) {
      assert.equal(forbidden in rawRecord, false, `Unexpected key "${forbidden}"`);
    }
    for (const field of meta.customFields) {
      assert.equal("value" in field, false);
    }
  });

  it("bitwarden_search_items and bitwarden_get_item_metadata return sanitized metadata only", async () => {
    const rawItems = [
      makeFullSecretItem(),
      makeFullSecretItem({
        id: ITEM_ID_2,
        name: "ssh-deploy-key",
        type: 5,
        login: null,
        notes: "SSH_NOTE_SECRET",
        fields: [{ name: "PASSPHRASE", value: "SSH_PASS_SECRET", type: 1 }],
      }),
    ];
    const seenArgs: string[][] = [];
    const cli = (async (args: string[]) => {
      seenArgs.push(args);
      if (args[0] === "list" && args[1] === "items") return rawItems;
      if (args[0] === "get" && args[1] === "item") return rawItems[0];
      if (args[0] === "list" && args[1] === "folders") {
        return [{ id: FOLDER_ID, name: "Infra", extraSecretField: "should-strip" }];
      }
      if (args[0] === "list" && args[1] === "collections") {
        return [
          {
            id: COLLECTION_ID,
            organizationId: ORG_ID,
            name: "Platform",
            externalId: "ext-1",
          },
        ];
      }
      throw new Error(`Unexpected bw args: ${args.join(" ")}`);
    }) as unknown as Cli;

    await withEnv({ BW_SESSION: "BW_SESSION_SENTINEL_XYZ" }, async () => {
      const readTools = toolsForTier(bitwarden, "read", makeConfig());
      const searchTool = readTools.find((t) => t.name === "bitwarden_search_items");
      const getTool = readTools.find((t) => t.name === "bitwarden_get_item_metadata");
      const foldersTool = readTools.find((t) => t.name === "bitwarden_list_folders");
      const collectionsTool = readTools.find((t) => t.name === "bitwarden_list_collections");
      assert.ok(searchTool && getTool && foldersTool && collectionsTool);

      const ctx = { cli } as unknown as ToolContext;
      const searchOut = (await searchTool.run(
        { search: "prod", folderId: FOLDER_ID, limit: 1 },
        ctx,
      )) as unknown[];
      assert.equal(searchOut.length, 1);
      assertNoSecretsInOutput(searchOut, ["SSH_NOTE_SECRET", "SSH_PASS_SECRET"]);
      assert.deepEqual(seenArgs[0], ["list", "items", "--search", "prod", "--folderid", FOLDER_ID]);

      const getOut = await getTool.run({ id: ITEM_ID }, ctx);
      assertNoSecretsInOutput(getOut);
      assert.deepEqual(seenArgs[1], ["get", "item", ITEM_ID]);

      const foldersOut = await foldersTool.run({ search: "Inf" }, ctx);
      assert.deepEqual(foldersOut, [{ id: FOLDER_ID, name: "Infra" }]);

      const collectionsOut = await collectionsTool.run({ organizationId: ORG_ID }, ctx);
      assert.deepEqual(collectionsOut, [
        { id: COLLECTION_ID, organizationId: ORG_ID, name: "Platform" },
      ]);

      await assert.rejects(() => getItemMetadata(cli, "--flag-injection"), /must not start with/);
    });
  });

  it("bitwarden_status and sanitizeStatus never expose BW_SESSION", async () => {
    const raw: BwStatusRaw & { sessionKey?: string } = {
      status: "unlocked",
      serverUrl: "https://vault.example.com",
      lastSync: "2026-02-01T12:00:00.000Z",
      userEmail: "ops@example.com",
      userId: "user-123",
      sessionKey: "BW_SESSION_SENTINEL_XYZ",
    };
    const status = sanitizeStatus(raw, { BW_SESSION: "BW_SESSION_SENTINEL_XYZ" });
    assert.deepEqual(status, {
      status: "unlocked",
      unlocked: true,
      serverUrl: "https://vault.example.com",
      lastSync: "2026-02-01T12:00:00.000Z",
      userEmail: "ops@example.com",
      userId: "user-123",
      sessionConfigured: true,
    });
    assertNoSecretsInOutput(status);

    const cli = (async (args: string[]) => {
      assert.deepEqual(args, ["status"]);
      return raw;
    }) as unknown as Cli;
    const liveStatus = await getVaultStatus(cli, { BW_SESSION: "BW_SESSION_SENTINEL_XYZ" });
    assert.equal(liveStatus.sessionConfigured, true);
    assertNoSecretsInOutput(liveStatus);
  });
});

describe("ops-bitwarden blind .env injection", () => {
  it("formats and merges env entries while preserving comments, export prefixes, and unrelated keys", () => {
    assert.equal(formatEnvValue("simple_val-123"), "simple_val-123");
    assert.equal(formatEnvValue("has space$1"), '"has space\\$1"');
    assert.equal(formatEnvValue('line1\nline2"q\\s'), '"line1\\nline2\\"q\\\\s"');

    const existing = [
      "# Application config",
      "UNRELATED_KEEP=stay-safe",
      "export DB_PASS=old-pass",
      "",
      "ANOTHER=value",
      "",
    ].join("\n");
    const updates = new Map<string, string>([
      ["DB_PASS", "new$pass with space"],
      ["API_KEY", "tok_12345"],
    ]);
    const merged = mergeEnvContent(existing, updates);
    assert.deepEqual(merged.updatedKeys, ["DB_PASS"]);
    assert.deepEqual(merged.createdKeys, ["API_KEY"]);
    assert.equal(
      merged.content,
      [
        "# Application config",
        "UNRELATED_KEEP=stay-safe",
        'export DB_PASS="new\\$pass with space"',
        "",
        "ANOTHER=value",
        "API_KEY=tok_12345",
        "",
      ].join("\n"),
    );
  });

  it("validates target paths against scope, opsHome, .git, env naming, directories, and symlinks", async () => {
    await withTempDir(async (dir) => {
      const opsDir = join(dir, "ops-home");
      const workDir = join(dir, "project");
      const otherDir = join(dir, "outside");
      const gitDir = join(workDir, ".git");
      mkdirSync(opsDir, { recursive: true });
      mkdirSync(gitDir, { recursive: true });
      mkdirSync(otherDir, { recursive: true });

      await withEnv({ OPS_HOME: opsDir }, () => {
        assert.throws(() => assertEnvTargetPath("relative/.env", [workDir]), /absolute/);
        assert.throws(() => assertEnvTargetPath(`${workDir}/../project/.env`, [workDir]), /\.\./);
        assert.throws(() => assertEnvTargetPath(join(otherDir, ".env"), [workDir]), /allowedRoots/);
        assert.throws(() => assertEnvTargetPath(join(opsDir, ".env"), undefined), /ops home/);
        assert.throws(() => assertEnvTargetPath(join(opsDir, "custom.env"), undefined), /ops home/);
        mkdirSync(join(opsDir, "sub"), { recursive: true });
        assert.throws(
          () => assertEnvTargetPath(join(opsDir, "sub", "yarba.env"), undefined),
          /ops home/,
        );
        // Direct allowlisted provider credential files inside ~/.ops are permitted even when allowedRoots restricts workspaces.
        assert.equal(
          assertEnvTargetPath(join(opsDir, "yarba.env"), [workDir]),
          join(opsDir, "yarba.env"),
        );
        assert.equal(
          assertEnvTargetPath(join(opsDir, "persona.env"), [workDir]),
          join(opsDir, "persona.env"),
        );
        assert.equal(
          assertEnvTargetPath(join(opsDir, "inhouse.env"), [workDir]),
          join(opsDir, "inhouse.env"),
        );
        assert.throws(() => assertEnvTargetPath(join(gitDir, ".env"), [workDir]), /\.git/);
        assert.throws(
          () => assertEnvTargetPath(join(workDir, "secrets.txt"), [workDir]),
          /must be named \.env/,
        );
        assert.throws(
          () => assertEnvTargetPath(join(workDir, "missing", ".env"), [workDir]),
          /does not exist/,
        );

        const dirNamedEnv = join(workDir, "bad.env");
        mkdirSync(dirNamedEnv);
        assert.throws(() => assertEnvTargetPath(dirNamedEnv, [workDir]), /is a directory/);

        assert.equal(assertEnvTargetPath(join(workDir, ".env"), [workDir]), join(workDir, ".env"));
        assert.equal(
          assertEnvTargetPath(join(workDir, ".env.local"), [workDir]),
          join(workDir, ".env.local"),
        );
        assert.equal(
          assertEnvTargetPath(join(workDir, "prod.env"), [workDir]),
          join(workDir, "prod.env"),
        );

        const realEnv = join(workDir, ".env.real");
        const linkEnv = join(workDir, ".env.link");
        writeFileSync(realEnv, "A=1\n", "utf8");
        let symlinkCreated = false;
        try {
          symlinkSync(realEnv, linkEnv);
          symlinkCreated = true;
        } catch {
          // Symlink creation can require elevation on Windows without Developer Mode.
        }
        if (symlinkCreated) {
          assert.throws(() => assertEnvTargetPath(linkEnv, [workDir]), /symlink/);
          rmSync(realEnv);
          assert.throws(() => assertEnvTargetPath(linkEnv, [workDir]), /symlink/);
        }
      });
    });
  });

  it("extractSecretField rejects missing or NUL-containing fields without leaking secret values", () => {
    const item = makeFullSecretItem();
    assert.equal(
      extractSecretField(item, { envKey: "DB_PASS", itemId: ITEM_ID, source: "password" }),
      "SUPER_SECRET_PASSWORD_123!",
    );
    assert.equal(
      extractSecretField(item, {
        envKey: "API_KEY",
        itemId: ITEM_ID,
        source: "field",
        fieldName: "API_KEY",
      }),
      "HIDDEN_API_KEY_SECRET_456",
    );
    assert.throws(
      () =>
        extractSecretField(item, {
          envKey: "MISSING_KEY",
          itemId: ITEM_ID,
          source: "field",
          fieldName: "NOPE",
        }),
      /Custom field "NOPE" was not found/,
    );
    const badItem = makeFullSecretItem({
      login: { username: "u", password: "bad\0password", totp: null, uris: [] },
    });
    assert.throws(
      () => extractSecretField(badItem, { envKey: "DB_PASS", itemId: ITEM_ID, source: "password" }),
      /NUL byte/,
    );
  });

  it("injects secrets blindly into target .env, preserves unrelated keys, enforces confirm, and returns no secrets", async () => {
    await withTempDir(async (dir) => {
      const targetPath = join(dir, ".env.local");
      writeFileSync(
        targetPath,
        "# Keep comment\nUNRELATED_KEY=keep_me\nexport DB_PASS=old_pass\n",
        "utf8",
      );

      const item = makeFullSecretItem();
      let cliCalls = 0;
      const cli = (async (args: string[]) => {
        cliCalls++;
        if (args[0] === "get" && args[1] === "item" && args[2] === ITEM_ID) {
          return item;
        }
        throw new Error(`Unexpected cli call: ${args.join(" ")}`);
      }) as unknown as Cli;

      const pcfg = makeProviderConfig([dir]);
      const env = { BW_SESSION: "BW_SESSION_SENTINEL_XYZ" };

      await assert.rejects(
        () =>
          injectEnv(
            cli,
            {
              targetPath,
              mappings: [{ envKey: "DB_PASS", itemId: ITEM_ID, source: "password" }],
              confirm: "inject:wrong",
            },
            pcfg,
            env,
          ),
        /Confirmation mismatch/,
      );
      assert.equal(cliCalls, 0);

      await assert.rejects(
        () =>
          injectEnv(
            cli,
            {
              targetPath,
              mappings: [
                { envKey: "DUP", itemId: ITEM_ID, source: "password" },
                { envKey: "DUP", itemId: ITEM_ID, source: "username" },
              ],
              confirm: `inject:${basename(targetPath)}`,
            },
            pcfg,
            env,
          ),
        /Duplicate envKey "DUP"/,
      );

      const res = await injectEnv(
        cli,
        {
          targetPath,
          mappings: [
            { envKey: "DB_PASS", itemId: ITEM_ID, source: "password" },
            { envKey: "DB_USER", itemId: ITEM_ID, source: "username" },
            { envKey: "DB_TOTP", itemId: ITEM_ID, source: "totp" },
            { envKey: "DB_NOTES", itemId: ITEM_ID, source: "notes" },
            {
              envKey: "SVC_API_KEY",
              itemId: ITEM_ID,
              source: "field",
              fieldName: "API_KEY",
            },
          ],
          confirm: "inject:.env.local",
        },
        pcfg,
        env,
      );

      // Same itemId was cached across all 5 mappings.
      assert.equal(cliCalls, 1);
      assert.deepEqual(res, {
        path: targetPath,
        keysWritten: ["DB_PASS", "DB_USER", "DB_TOTP", "DB_NOTES", "SVC_API_KEY"],
        updatedCount: 1,
        createdCount: 4,
      });
      assertNoSecretsInOutput(res);

      const written = readFileSync(targetPath, "utf8");
      assert.match(written, /^# Keep comment/m);
      assert.match(written, /^UNRELATED_KEY=keep_me$/m);
      assert.match(written, /^export DB_PASS="SUPER_SECRET_PASSWORD_123!"$/m);
      assert.match(written, /^DB_USER=svc-prod$/m);
      assert.match(written, /^DB_TOTP=JBSWY3DPEHPK3PXP_SECRET_TOTP$/m);
      assert.match(written, /^DB_NOTES=TOP_SECRET_RECOVERY_NOTE_998877$/m);
      assert.match(written, /^SVC_API_KEY=HIDDEN_API_KEY_SECRET_456$/m);

      if (process.platform !== "win32") {
        assert.equal(statSync(targetPath).mode & 0o777, 0o600);
      }

      const cfg = makeConfig([dir]);
      const writeTools = toolsForTier(bitwarden, "write", cfg);
      await assert.rejects(
        () =>
          callTool(
            bitwarden,
            writeTools,
            "bitwarden_inject_env",
            {
              targetPath: join(tmpdir(), "outside-root", ".env"),
              mappings: [{ envKey: "DB_PASS", itemId: ITEM_ID, source: "password" }],
              confirm: "inject:.env",
            },
            cfg,
          ),
        /Scope policy:.*allowedRoots/,
      );

      await assert.rejects(
        () =>
          callTool(
            bitwarden,
            writeTools,
            "bitwarden_inject_env",
            {
              targetPath,
              mappings: [{ envKey: "DB_PASS", itemId: ITEM_ID, source: "password" }],
              confirm: "inject:wrong",
            },
            cfg,
          ),
        /Confirmation mismatch/,
      );

      // End-to-end provisioning into ~/.ops/yarba.env succeeds with 0o600 permissions even when allowedRoots restricts workspace dirs.
      const fakeOpsDir = join(dir, "isolated-ops-home");
      mkdirSync(fakeOpsDir, { recursive: true });
      const yarbaEnvPath = join(fakeOpsDir, "yarba.env");
      const opsEnv = { OPS_HOME: fakeOpsDir, BW_SESSION: env.BW_SESSION };
      await withEnv(opsEnv, async () => {
        const injected = await injectEnv(
          cli,
          {
            targetPath: yarbaEnvPath,
            mappings: [{ envKey: "YARBA_AGENT_TOKEN", itemId: ITEM_ID, source: "password" }],
            confirm: "inject:yarba.env",
          },
          { ...pcfg, scope: { allowedRoots: [dir] } },
          opsEnv,
        );
        assert.deepEqual(injected, {
          path: yarbaEnvPath,
          keysWritten: ["YARBA_AGENT_TOKEN"],
          updatedCount: 0,
          createdCount: 1,
        });
        assert.match(
          readFileSync(yarbaEnvPath, "utf8"),
          /^YARBA_AGENT_TOKEN="SUPER_SECRET_PASSWORD_123!"$/m,
        );
      });
    });
  });
});

describe("ops-bitwarden login creation and rotation never leak passwords", () => {
  it("generateHighEntropyPassword enforces bounds and character-class diversity", () => {
    assert.throws(() => generateHighEntropyPassword(19), /between 20 and 128/);
    assert.throws(() => generateHighEntropyPassword(129), /between 20 and 128/);
    assert.throws(() => generateHighEntropyPassword(24.5), /between 20 and 128/);

    const withSymbols = generateHighEntropyPassword(32, true);
    assert.equal(withSymbols.length, 32);
    assert.match(withSymbols, /[A-Z]/);
    assert.match(withSymbols, /[a-z]/);
    assert.match(withSymbols, /[0-9]/);
    assert.match(withSymbols, /[!@#$%^&*()-_=+[\]{}:,.?]/);
    assert.doesNotMatch(withSymbols, /["'\\\s]/);

    const alphaNumOnly = generateHighEntropyPassword(24, false);
    assert.equal(alphaNumOnly.length, 24);
    assert.match(alphaNumOnly, /^[A-Za-z0-9]{24}$/);
    assert.match(alphaNumOnly, /[A-Z]/);
    assert.match(alphaNumOnly, /[a-z]/);
    assert.match(alphaNumOnly, /[0-9]/);
  });

  it("bitwarden_create_login generates a password in Node and never returns it", async () => {
    let sentPassword = "";
    const writeTools = toolsForTier(bitwarden, "write", makeConfig());
    const createTool = writeTools.find((t) => t.name === "bitwarden_create_login");
    assert.ok(createTool);

    const cli = (async (args: string[], opts?: { input?: string }) => {
      assert.deepEqual(args, ["create", "item", "--organizationid", ORG_ID]);
      assert.ok(opts?.input);
      const decoded = JSON.parse(Buffer.from(opts.input, "base64").toString("utf8")) as BwItemRaw;
      assert.equal(decoded.type, 1);
      assert.equal(decoded.name, "github-bot");
      assert.equal(decoded.login?.username, "bot@example.com");
      sentPassword = decoded.login?.password ?? "";
      assert.equal(sentPassword.length, 28);

      return {
        id: ITEM_ID,
        name: "github-bot",
        folderId: FOLDER_ID,
        organizationId: ORG_ID,
        creationDate: "2026-03-01T00:00:00.000Z",
        revisionDate: "2026-03-01T00:00:00.000Z",
        login: {
          username: "bot@example.com",
          password: sentPassword,
        },
      };
    }) as unknown as Cli;

    await withEnv({ BW_SESSION: "BW_SESSION_SENTINEL_XYZ" }, async () => {
      const result = await createTool.run(
        {
          name: "github-bot",
          username: "bot@example.com",
          uris: ["https://github.com"],
          folderId: FOLDER_ID,
          organizationId: ORG_ID,
          length: 28,
          includeSymbols: true,
        },
        { cli } as unknown as ToolContext,
      );

      assert.ok(sentPassword.length === 28);
      assert.deepEqual(result, {
        id: ITEM_ID,
        name: "github-bot",
        folderId: FOLDER_ID,
        organizationId: ORG_ID,
        username: "bot@example.com",
        creationDate: "2026-03-01T00:00:00.000Z",
        revisionDate: "2026-03-01T00:00:00.000Z",
      });
      assertNoSecretsInOutput(result, [sentPassword]);
    });
  });

  it("bitwarden_rotate_password requires confirm, rejects non-logins, preserves fields, and never leaks old or new password", async () => {
    const writeTools = toolsForTier(bitwarden, "write", makeConfig());
    const rotateTool = writeTools.find((t) => t.name === "bitwarden_rotate_password");
    assert.ok(rotateTool);

    const oldPassword = "OLD_ROTATE_PASSWORD_SECRET!";
    let newPassword = "";

    const cli = (async (args: string[], opts?: { input?: string }) => {
      if (args[0] === "get" && args[1] === "item" && args[2] === ITEM_ID_2) {
        return makeFullSecretItem({ id: ITEM_ID_2, type: 2, login: null });
      }
      if (args[0] === "get" && args[1] === "item" && args[2] === ITEM_ID) {
        return makeFullSecretItem({
          login: {
            username: "svc-prod",
            password: oldPassword,
            totp: "TOTP_KEEP",
            uris: [{ match: 0, uri: "https://db.example.internal" }],
          },
        });
      }
      if (args[0] === "edit" && args[1] === "item" && args[2] === ITEM_ID) {
        assert.ok(opts?.input);
        const edited = JSON.parse(Buffer.from(opts.input, "base64").toString("utf8")) as BwItemRaw;
        newPassword = edited.login?.password ?? "";
        assert.equal(newPassword.length, 36);
        assert.notEqual(newPassword, oldPassword);
        assert.equal(edited.notes, "TOP_SECRET_RECOVERY_NOTE_998877");
        assert.equal(edited.login?.totp, "TOTP_KEEP");
        return {
          ...edited,
          revisionDate: "2026-03-02T00:00:00.000Z",
          login: {
            ...edited.login,
            passwordRevisionDate: "2026-03-02T00:00:00.000Z",
          },
        };
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    }) as unknown as Cli;

    await withEnv({ BW_SESSION: "BW_SESSION_SENTINEL_XYZ" }, async () => {
      const ctx = { cli } as unknown as ToolContext;

      await assert.rejects(
        async () => rotateTool.run({ id: ITEM_ID, confirm: "rotate:wrong" }, ctx),
        /Confirmation mismatch/,
      );

      await assert.rejects(
        async () => rotateTool.run({ id: ITEM_ID_2, confirm: `rotate:${ITEM_ID_2}` }, ctx),
        /not a login item/,
      );

      const rotated = await rotateTool.run(
        { id: ITEM_ID, confirm: `rotate:${ITEM_ID}`, length: 36, includeSymbols: true },
        ctx,
      );

      assert.equal(newPassword.length, 36);
      assert.deepEqual(rotated, {
        id: ITEM_ID,
        name: "prod-database",
        revisionDate: "2026-03-02T00:00:00.000Z",
        passwordRevisionDate: "2026-03-02T00:00:00.000Z",
        rotated: true,
      });
      assertNoSecretsInOutput(rotated, [oldPassword, newPassword]);
    });
  });

  it("encodeBwPayload encodes JSON as base64", () => {
    const encoded = encodeBwPayload({ type: 1, name: "demo" });
    assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64").toString("utf8")), {
      type: 1,
      name: "demo",
    });
  });

  it("bitwarden_sync runs sync and returns non-secret sync metadata", async () => {
    const writeTools = toolsForTier(bitwarden, "write", makeConfig());
    const syncTool = writeTools.find((t) => t.name === "bitwarden_sync");
    assert.ok(syncTool);

    const seenArgs: string[][] = [];
    const cli = (async (args: string[]) => {
      seenArgs.push(args);
      if (args[0] === "sync") return "";
      if (args[0] === "status") {
        return {
          status: "unlocked",
          lastSync: "2026-03-03T10:00:00.000Z",
          serverUrl: "https://vault.example.com",
          userEmail: "ops@example.com",
          userId: "u1",
        };
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    }) as unknown as Cli;

    await withEnv({ BW_SESSION: "BW_SESSION_SENTINEL_XYZ" }, async () => {
      const res = await syncTool.run({ force: true }, { cli } as unknown as ToolContext);
      assert.deepEqual(seenArgs, [["sync", "--force"], ["status"]]);
      assert.deepEqual(res, {
        synced: true,
        lastSync: "2026-03-03T10:00:00.000Z",
        serverUrl: "https://vault.example.com",
      });
      assertNoSecretsInOutput(res);
    });
  });

  it("bitwarden_import_secure_note_from_file imports blindly with duplicate prevention, verification, and zero leakage (RPT-0156)", async () => {
    const writeTools = toolsForTier(bitwarden, "write", makeConfig());
    const importTool = writeTools.find((t) => t.name === "bitwarden_import_secure_note_from_file");
    assert.ok(importTool);

    await withTempDir(async (dir) => {
      const keyPath = join(dir, "signing.key");
      const secretBody = "PRIVATE_RECOVERY_KEY_MATERIAL_987654321\nLINE_TWO_SECRET";
      writeFileSync(keyPath, secretBody, "utf8");

      const pcfg = makeProviderConfig([dir]);

      let storedNote = "";
      let existingItems: BwItemRaw[] = [];
      const cli = (async (args: string[], opts?: { input?: string }) => {
        if (args[0] === "list" && args[1] === "items") {
          return existingItems;
        }
        if (args[0] === "create" && args[1] === "item") {
          assert.ok(opts?.input);
          const decoded = JSON.parse(
            Buffer.from(opts.input, "base64").toString("utf8"),
          ) as BwItemRaw;
          assert.equal(decoded.type, 2);
          assert.equal(decoded.name, "Adana Signing Key");
          storedNote = decoded.notes ?? "";
          return {
            id: ITEM_ID,
            type: 2,
            name: decoded.name,
            folderId: FOLDER_ID,
            organizationId: null,
            notes: storedNote,
            creationDate: "2026-12-31T21:00:00.000Z",
            revisionDate: "2026-12-31T21:00:00.000Z",
          };
        }
        if (args[0] === "get" && args[1] === "item" && args[2] === ITEM_ID) {
          return {
            id: ITEM_ID,
            type: 2,
            name: "Adana Signing Key",
            folderId: FOLDER_ID,
            organizationId: null,
            notes: storedNote,
            creationDate: "2026-12-31T21:00:00.000Z",
            revisionDate: "2026-12-31T21:00:00.000Z",
          };
        }
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      }) as unknown as Cli;

      await withEnv({ BW_SESSION: "BW_SESSION_SENTINEL_XYZ" }, async () => {
        const ctx = { cli, provider: pcfg } as unknown as ToolContext;

        await assert.rejects(
          async () =>
            importTool.run(
              { name: "Adana Signing Key", sourcePath: keyPath, confirm: "import-note:wrong.key" },
              ctx,
            ),
          /Confirmation mismatch/,
        );

        const created = await importTool.run(
          {
            name: "Adana Signing Key",
            sourcePath: keyPath,
            folderId: FOLDER_ID,
            allowDuplicate: false,
            confirm: "import-note:signing.key",
          },
          ctx,
        );
        assert.equal(storedNote, secretBody);
        assert.deepEqual(created, {
          id: ITEM_ID,
          name: "Adana Signing Key",
          type: "secure_note",
          folderId: FOLDER_ID,
          organizationId: null,
          sourcePath: keyPath,
          verified: true,
          creationDate: "2026-12-31T21:00:00.000Z",
          revisionDate: "2026-12-31T21:00:00.000Z",
        });
        assertNoSecretsInOutput(created, [secretBody, "PRIVATE_RECOVERY_KEY_MATERIAL_987654321"]);

        existingItems = [{ id: ITEM_ID, type: 2, name: "Adana Signing Key", deletedDate: null }];
        await assert.rejects(
          async () =>
            importTool.run(
              {
                name: "adana signing key",
                sourcePath: keyPath,
                allowDuplicate: false,
                confirm: "import-note:signing.key",
              },
              ctx,
            ),
          /already exists/,
        );
      });
    });
  });
});

describe("ops-bitwarden vault lock, missing BW_SESSION, and auth hygiene", () => {
  it("fails fast with actionable error when BW_SESSION is missing or blank", async () => {
    assert.equal(hasSessionEnv({}), false);
    assert.equal(hasSessionEnv({ BW_SESSION: "   " }), false);
    assert.equal(hasSessionEnv({ BW_SESSION: "token" }), true);
    assert.throws(() => assertSessionEnv({}), /Missing BW_SESSION.*bw unlock --raw/);

    let called = false;
    const neverCli = (async () => {
      called = true;
      return [];
    }) as unknown as Cli;

    await assert.rejects(() => getItemMetadata(neverCli, ITEM_ID, {}), /Missing BW_SESSION/);
    assert.equal(called, false);
  });

  it("bitwarden_whoami reports locked and unauthenticated states cleanly without leaking secrets", async () => {
    const lockedCli = (async () => ({
      status: "locked",
      userEmail: "ops@example.com",
      userId: "u1",
      serverUrl: "https://vault.example.com",
      lastSync: null,
    })) as unknown as Cli;

    await assert.rejects(
      () => getWhoami(lockedCli, { BW_SESSION: "BW_SESSION_SENTINEL_XYZ" }),
      /vault is locked or BW_SESSION is missing/,
    );

    const unlockedNoEnvCli = (async () => ({
      status: "unlocked",
      userEmail: "ops@example.com",
      userId: "u1",
      serverUrl: "https://vault.example.com",
      lastSync: null,
    })) as unknown as Cli;

    await assert.rejects(() => getWhoami(unlockedNoEnvCli, {}), /BW_SESSION is missing/);

    const loggedOutCli = (async () => ({ status: "unauthenticated" })) as unknown as Cli;
    await assert.rejects(() => getWhoami(loggedOutCli, {}), /not logged in.*bw login/);
  });

  it("normalizes locked/logged-out bw errors and redacts inline secrets", async () => {
    const lockedErrCli = (async () => {
      throw new Error('bw exited with code 1: Vault is locked. password="LEAKED_INLINE_PASSWORD"');
    }) as unknown as Cli;

    await assert.rejects(
      () => getItemMetadata(lockedErrCli, ITEM_ID, { BW_SESSION: "ok" }),
      (err: unknown) => {
        assert.ok(err instanceof ToolError);
        assert.match(err.message, /vault is locked.*ops bitwarden unlock/i);
        assert.equal(err.message.includes("LEAKED_INLINE_PASSWORD"), false);
        return true;
      },
    );

    const rawSecretErrCli = (async () => {
      throw new Error(
        'request failed for https://user:MY_URL_SECRET@vault.example.com api_key="MY_KEY_SECRET_123"',
      );
    }) as unknown as Cli;

    await assert.rejects(
      () => getItemMetadata(rawSecretErrCli, ITEM_ID, { BW_SESSION: "ok" }),
      (err: unknown) => {
        assert.ok(err instanceof ToolError);
        assert.equal(err.message.includes("MY_URL_SECRET"), false);
        assert.equal(err.message.includes("MY_KEY_SECRET_123"), false);
        assert.match(err.message, /\[REDACTED:/);
        return true;
      },
    );
  });

  it("never exposes masterPassword or BW_SESSION as MCP tool input parameters", () => {
    for (const tool of bitwarden.tools) {
      const props = Object.keys(tool.input?.properties ?? {});
      for (const forbidden of [
        "session",
        "bwSession",
        "BW_SESSION",
        "masterPassword",
        "password",
      ]) {
        assert.equal(
          props.includes(forbidden),
          false,
          `${tool.name} must not accept "${forbidden}" as an MCP parameter`,
        );
      }
    }
  });

  it("reads live ~/.ops/bitwarden.session per call and passes BW_SESSION to cli without restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tickit-bw-session-"));
    try {
      const env = { OPS_HOME: dir };
      assert.equal(hasSessionEnv(env), false);
      assert.equal(resolveBitwardenSession(env).source, "none");
      assert.equal(formatBitwardenStatusReport(env).json.ready, false);

      const savedPath = writeBitwardenSession("LIVE_SESSION_FILE_KEY", env);
      assert.equal(savedPath, join(dir, "bitwarden.session"));
      assert.equal(hasSessionEnv(env), true);
      assert.equal(resolveBitwardenSession(env).source, "file");
      assert.equal(formatBitwardenStatusReport(env).json.ready, true);

      let receivedEnv: Record<string, string> | undefined;
      const captureCli = (async (_args: string[], opts?: { env?: Record<string, string> }) => {
        receivedEnv = opts?.env;
        return { id: ITEM_ID, name: "Demo", type: 1 };
      }) as unknown as Cli;

      const meta = await getItemMetadata(captureCli, ITEM_ID, env);
      assert.equal(meta.id, ITEM_ID);
      assert.deepEqual(receivedEnv, { BW_SESSION: "LIVE_SESSION_FILE_KEY" });

      assert.equal(clearBitwardenSession(env), true);
      assert.equal(clearBitwardenSession(env), false);
      assert.equal(hasSessionEnv(env), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("ops-bitwarden shellRules", () => {
  const rules = bitwarden.shellRules ?? [];
  const decide = (cmd: string) => evaluateShell(normalizeCommand(cmd), rules).permission;

  it("denies raw secret-printing, export, session-arg, unlock --raw, and serve commands", () => {
    for (const cmd of [
      "bw get password github",
      "bw get totp github",
      "bw get notes prod-note",
      "bw get exposed user@example.com",
      "bw get exposure user@example.com",
      `bw get item ${ITEM_ID}`,
      `bw get attachment id_ed25519 --itemid ${ITEM_ID}`,
      "bw.exe --raw get password github",
      "bw --nointeraction get item demo",
      "bw list items",
      "bw list items --search prod",
      "bw export --format json",
      "bw unlock --raw",
      "bw --raw unlock",
      "bw login --raw",
      "bw --raw login",
      "bw serve --port 8087",
      "bw list folders --session raw-session-token",
      "bw status --session=raw-session-token",
    ]) {
      assert.equal(decide(cmd), "deny", cmd);
    }
  });

  it("asks before mutating vault or session state via bw CLI", () => {
    for (const cmd of [
      "bw sync",
      "bw sync --force",
      "bw lock",
      "bw unlock",
      "bw login",
      "bw logout",
      "bw create item eyJ...",
      `bw edit item ${ITEM_ID} eyJ...`,
      `bw delete item ${ITEM_ID}`,
      "bw config server https://vault.example.com",
    ]) {
      assert.equal(decide(cmd), "ask", cmd);
    }
  });

  it("allows safe read-only metadata/status commands", () => {
    for (const cmd of [
      "bw status",
      "bw list folders",
      "bw list collections",
      "bw --version",
      "bw --help",
    ]) {
      assert.equal(decide(cmd), "allow", cmd);
    }
  });

  it("wires hooks.json beforeShell commandMatcher for bw invocations", () => {
    const hooksPath = join(
      import.meta.dirname,
      "..",
      "plugins",
      "ops-bitwarden",
      "hooks",
      "hooks.json",
    );
    const parsed = JSON.parse(readFileSync(hooksPath, "utf8")) as {
      hooks: {
        beforeMcp?: Array<{ command: string }>;
        beforeShell?: Array<{ command: string; commandMatcher?: string }>;
      };
    };
    assert.ok(parsed.hooks.beforeMcp?.length);
    const matcherSrc = parsed.hooks.beforeShell?.[0]?.commandMatcher;
    assert.ok(matcherSrc);
    const matcher = new RegExp(matcherSrc);
    assert.equal(matcher.test("bw get password github"), true);
    assert.equal(matcher.test("bw.exe --raw get item 123"), true);
    assert.equal(matcher.test("bw export --format json"), true);
    assert.equal(matcher.test("bw unlock --raw"), true);
    assert.equal(matcher.test("echo bw-help"), false);
  });

  it("guides the agent through an in-flow terminal unlock and live retry without restart when locked", async () => {
    await withTempDir(async (dir) => {
      const opsDir = join(dir, "ops-home");
      const workDir = join(dir, "project");
      mkdirSync(opsDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });
      const env: NodeJS.ProcessEnv = { OPS_HOME: opsDir };

      const lockedStatus = sanitizeStatus(
        {
          status: "locked",
          serverUrl: "https://vault.example.com",
          lastSync: "2026-03-01T00:00:00.000Z",
          userEmail: "ops@example.com",
          userId: "u1",
        },
        env,
      );
      assert.equal(lockedStatus.unlocked, false);
      assert.equal(lockedStatus.sessionConfigured, false);
      assert.equal(lockedStatus.remediation, BITWARDEN_IN_FLOW_UNLOCK_REMEDIATION);
      assert.match(lockedStatus.remediation ?? "", /in-flow.*ops bitwarden unlock.*0600/i);
      assert.match(lockedStatus.remediation ?? "", /do not abandon the task/i);

      const cli = (async (args: string[], opts?: { env?: Record<string, string> }) => {
        if (opts?.env?.BW_SESSION !== "FRESH_LIVE_SESSION") {
          throw new Error("Vault is locked.");
        }
        if (args[0] === "list" && args[1] === "items") {
          return [makeFullSecretItem({ name: "openrouter-api-key" })];
        }
        if (args[0] === "get" && args[1] === "item") {
          return makeFullSecretItem({ name: "openrouter-api-key" });
        }
        throw new Error(`Unexpected args: ${args.join(" ")}`);
      }) as unknown as Cli;

      // 1. Missing session before unlock gives in-flow remediation.
      await assert.rejects(
        () => searchItems(cli, { search: "openrouter-api-key" }, env),
        /in-flow.*ops bitwarden unlock.*zero restart/i,
      );

      // 2. Expired session in file also gives in-flow remediation.
      writeBitwardenSession("EXPIRED_SESSION_TOKEN", env);
      await assert.rejects(
        () => searchItems(cli, { search: "openrouter-api-key" }, env),
        /Bitwarden vault is locked.*in-flow.*ops bitwarden unlock/i,
      );
      await assert.rejects(
        () =>
          injectEnv(
            cli,
            {
              targetPath: join(workDir, ".env"),
              mappings: [{ envKey: "OPENROUTER_API_KEY", itemId: ITEM_ID, source: "password" }],
              confirm: "inject:.env",
            },
            makeProviderConfig([workDir]),
            env,
          ),
        /Bitwarden vault is locked.*in-flow.*ops bitwarden unlock/i,
      );

      // 3. User runs `ops bitwarden unlock` in their terminal -> next call succeeds immediately with zero restart.
      writeBitwardenSession("FRESH_LIVE_SESSION", env);
      const found = await searchItems(cli, { search: "openrouter-api-key" }, env);
      assert.equal(found.length, 1);
      assert.equal(found[0]?.name, "openrouter-api-key");
      assertNoSecretsInOutput(found, ["FRESH_LIVE_SESSION"]);

      const injected = await injectEnv(
        cli,
        {
          targetPath: join(workDir, ".env"),
          mappings: [{ envKey: "OPENROUTER_API_KEY", itemId: ITEM_ID, source: "password" }],
          confirm: "inject:.env",
        },
        makeProviderConfig([workDir]),
        env,
      );
      assert.deepEqual(injected.keysWritten, ["OPENROUTER_API_KEY"]);
      assertNoSecretsInOutput(injected, ["FRESH_LIVE_SESSION"]);
    });
  });
});
