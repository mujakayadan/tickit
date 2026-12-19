import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { evaluateShell } from "../packages/core/policy.ts";
import type { Cli, ProviderConfig, ToolContext } from "../packages/core/types.ts";
import architecture from "../plugins/ops-architecture/provider.ts";
import aws, { hideEnvValues } from "../plugins/ops-aws/provider.ts";
import bitwarden from "../plugins/ops-bitwarden/provider.ts";
import control from "../plugins/ops-control/provider.ts";
import { normalizeCommand } from "../plugins/ops-core/hooks/guardrails.ts";
import digitalocean from "../plugins/ops-digitalocean/provider.ts";
import fs from "../plugins/ops-fs/provider.ts";
import github, {
  assertBranchDeletable,
  assertChecksGreen,
  assertValidBranchName,
  buildPrPatch,
  buildRepoMetadataPatch,
  ensurePromotePr,
  formatPromoteBody,
  mergeMethodFor,
  parseGitHubRemote,
  planKeyOf,
  prepareSeedSource,
  resolveKeys,
  resolveRepoTopics,
  rulesetFor,
  updatedBody,
} from "../plugins/ops-github/provider.ts";
import google, {
  outsideDomains as googleOutsideDomains,
  pickGoogleAccount,
} from "../plugins/ops-google/provider.ts";
import {
  buildAddMessageFrame,
  inhouseStatus,
  uploadFile,
  websocketBase,
} from "../plugins/ops-inhouse/client.ts";
import inhouse from "../plugins/ops-inhouse/provider.ts";
import latex from "../plugins/ops-latex/provider.ts";
import memory from "../plugins/ops-memory/provider.ts";
import mermaid from "../plugins/ops-mermaid/provider.ts";
import mesh from "../plugins/ops-mesh/provider.ts";
import models from "../plugins/ops-models/provider.ts";
import { buildGraphUrl } from "../plugins/ops-msgraph/client.ts";
import msgraph, {
  ATTACHMENT_CHUNK_BYTES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_SIMPLE_MAX_BYTES,
  assertAttachmentUploadUrl,
  fileAttachments,
  outsideDomains,
  putAttachmentChunks,
  resolveMailAttachments,
  stripHtml,
} from "../plugins/ops-msgraph/provider.ts";
import oss from "../plugins/ops-oss/provider.ts";
import persona from "../plugins/ops-persona/provider.ts";
import research from "../plugins/ops-research/provider.ts";
import scaffold from "../plugins/ops-scaffold/provider.ts";
import vercel from "../plugins/ops-vercel/provider.ts";
import yarba from "../plugins/ops-yarba/provider.ts";
import zenodo from "../plugins/ops-zenodo/provider.ts";
import { PLUGINS_DIR, providerPlugins } from "../scripts/lib.ts";

const providers = [
  github,
  digitalocean,
  vercel,
  aws,
  scaffold,
  msgraph,
  google,
  mermaid,
  latex,
  architecture,
  control,
  memory,
  oss,
  models,
  research,
  yarba,
  inhouse,
  fs,
  bitwarden,
  zenodo,
  persona,
  mesh,
];

describe("provider list", () => {
  it("covers every provider plugin", () => {
    assert.deepEqual(providers.map((p) => `ops-${p.id}`).sort(), providerPlugins());
  });
});

describe("provider catalogs", () => {
  for (const p of providers) {
    it(`${p.id}: every privileged tool defines confirm + hint`, () => {
      for (const t of p.tools.filter((x) => x.tier === "privileged")) {
        assert.equal(typeof t.confirm, "function", t.name);
        assert.ok(t.confirmHint, t.name);
      }
    });
    it(`${p.id}: every mutating tool has a human summary`, () => {
      for (const t of p.tools.filter((x) => x.tier !== "read"))
        assert.equal(typeof t.summarize, "function", t.name);
    });
    it(`${p.id}: every binary it needs has an install recipe`, () => {
      const recipes = new Set((p.setup ?? []).map((s) => s.bin));
      for (const bin of [p.bin, ...(p.requires ?? [])].filter((b) => b !== "node")) {
        assert.ok(recipes.has(bin), bin);
      }
    });
    it(`${p.id}: onboarding names read tools, a sign-in for credentials, and its own skill`, () => {
      const { whoami, status, signIn, skill } = p.onboarding ?? {};
      const reads = new Set(p.tools.filter((t) => t.tier === "read").map((t) => t.name));
      for (const name of [whoami, status].filter((n) => n !== undefined)) {
        assert.ok(reads.has(name), name);
      }
      if (whoami) assert.ok(signIn?.command, "whoami needs signIn");
      if (skill) {
        assert.ok(existsSync(join(PLUGINS_DIR, `ops-${p.id}`, "skills", skill, "SKILL.md")), skill);
      }
    });
    it(`${p.id}: has at least one read tool`, () => {
      assert.ok(p.tools.some((t) => t.tier === "read"));
    });
    it(`${p.id}: shell rules are well-formed`, () => {
      for (const r of p.shellRules ?? []) {
        assert.ok(["ask", "deny"].includes(r.decision), r.id);
        assert.ok(r.re instanceof RegExp && r.reason, r.id);
        assert.ok(r.when === undefined || typeof r.when === "function", r.id);
      }
    });
  }
});

describe("github gitops merge rules", () => {
  it("squashes features into dev and merges promotions", () => {
    assert.equal(mergeMethodFor("dev", "muja/feat/login", "auto"), "squash");
    assert.equal(mergeMethodFor("dev", "muja/feat/login", "merge"), "merge");
    assert.equal(mergeMethodFor("main", "dev", "auto"), "merge");
    assert.equal(mergeMethodFor("main", "dependabot/npm_and_yarn/x-1.2.3", "auto"), "merge");
  });
  it("refuses feature branches into main and squashed promotions", () => {
    assert.throws(() => mergeMethodFor("main", "muja/feat/login", "auto"), /must target dev/);
    assert.throws(() => mergeMethodFor("main", "dev", "squash"), /merge commit/);
  });
  it("requires every check to pass", () => {
    assertChecksGreen([
      { name: "pr-policy", bucket: "pass" },
      { name: "docs", bucket: "skipping" },
    ]);
    assert.throws(() => assertChecksGreen([]), /No CI checks/);
    assert.throws(
      () => assertChecksGreen([{ name: "verify", bucket: "pending" }]),
      /verify \(pending\)/,
    );
  });
  it("builds branch rulesets with merge methods per branch", () => {
    const methods = (b: string) =>
      JSON.stringify(rulesetFor(b, ["pr-policy"])).match(
        /"allowed_merge_methods":(\[[^\]]*\])/,
      )?.[1];
    assert.equal(methods("main"), '["merge"]');
    assert.equal(methods("dev"), '["squash","merge"]');
    assert.match(JSON.stringify(rulesetFor("dev", ["pr-policy", "ci"])), /"context":"ci"/);
  });
});

describe("github plan import", () => {
  it("reads plan keys from issue titles", () => {
    assert.equal(planKeyOf("T-012 Build the order API"), "T-012");
    assert.equal(planKeyOf("E-3 Ordering"), "E-3");
    assert.equal(planKeyOf("Fix T-012 later"), undefined);
  });
  it("links the keys that have issues and reports the rest", () => {
    const refs = new Map([
      ["T-001", { key: "T-001", number: 45, url: "https://github.com/acme/app/issues/45" }],
    ]);
    assert.deepEqual(resolveKeys("- [ ] {{T-001}}\n- [ ] {{T-002}}", refs), {
      text: "- [ ] #45\n- [ ] {{T-002}}",
      unresolved: ["T-002"],
    });
  });
  it("appends lines naming new tasks to an existing epic and keeps its edits", () => {
    const ref = (key: string, number: number) =>
      [key, { key, number, url: `https://github.com/acme/app/issues/${number}` }] as const;
    const refs = new Map([ref("T-001", 45), ref("T-002", 46), ref("T-003", 47)]);
    const plan = "Tasks:\n- [ ] {{T-001}}\n- [ ] {{T-002}}\n- [ ] {{T-003}}";
    const current = "Tasks:\n- [x] #45 done early\n- [ ] {{T-002}}";
    assert.equal(
      updatedBody(current, plan, refs, new Set(["T-002", "T-003"])),
      "Tasks:\n- [x] #45 done early\n- [ ] #46\n- [ ] #47",
    );
    assert.equal(updatedBody("- [ ] #46\n- [ ] #47", plan, refs, new Set(["T-003"])), undefined);
    assert.equal(
      updatedBody("- [ ] #470", "- [ ] {{T-003}}", refs, new Set(["T-003"])),
      "- [ ] #470\n- [ ] #47",
    );
  });
  it("keeps the project board inside the owner scope", async () => {
    const scoped = { scope: { owners: ["acme"] } } as unknown as ProviderConfig;
    const scope = async (name: string, args: Record<string, unknown>) =>
      (await github.tools
        .find((t) => t.name === name)
        ?.scope?.(args as never, scoped, {} as ToolContext)) ?? "";
    const issues = [{ key: "T-001", title: "x", body: "y" }];
    assert.equal(await scope("github_issues_import", { repo: "acme/app", issues }), "");
    assert.match(
      await scope("github_issues_import", {
        repo: "acme/app",
        issues,
        project: { owner: "other", number: 1 },
      }),
      /"other" is not in/,
    );
    const url = "https://github.com/acme/app/issues/1";
    assert.equal(await scope("github_project_item_add", { owner: "acme", project: 1, url }), "");
    assert.match(
      await scope("github_project_item_add", { owner: "other", project: 1, url }),
      /"other" is not in/,
    );
  });
});

describe("msgraph requests", () => {
  it("builds Graph v1.0 URLs with literal OData keys and encoded values", () => {
    assert.equal(
      buildGraphUrl("/me/mailFolders/inbox/messages", {
        $top: 5,
        $filter: "isRead eq false",
        $search: undefined,
      }),
      "https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=5&$filter=isRead%20eq%20false",
    );
    assert.throws(() => buildGraphUrl("me/messages"), /invalid Microsoft Graph path/i);
    assert.throws(() => buildGraphUrl("/me/../users"), /invalid Microsoft Graph path/i);
    assert.throws(
      () => buildGraphUrl("/https://evil.example/v1.0/me"),
      /invalid Microsoft Graph path/i,
    );
  });
  it("builds Graph fileAttachments from absolute paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-msgraph-attach-"));
    const path = join(dir, "evidence.pdf");
    writeFileSync(path, "pdf-bytes");
    const [att] = fileAttachments([{ path, name: "Evidence.pdf" }]);
    assert.ok(att);
    assert.equal(att["@odata.type"], "#microsoft.graph.fileAttachment");
    assert.equal(att.name, "Evidence.pdf");
    assert.equal(att.contentType, "application/pdf");
    assert.equal(att.contentBytes, Buffer.from("pdf-bytes").toString("base64"));
  });
  it("rejects relative paths, missing files and oversized attachments", () => {
    assert.throws(() => fileAttachments([{ path: "relative.pdf" }]), /absolute/);
    assert.throws(
      () => fileAttachments([{ path: join(tmpdir(), "missing-ops-attach.bin") }]),
      /not found/,
    );
    const dir = mkdtempSync(join(tmpdir(), "ops-msgraph-attach-"));
    const path = join(dir, "big.bin");
    writeFileSync(path, Buffer.alloc(ATTACHMENT_MAX_BYTES + 1));
    assert.throws(() => resolveMailAttachments([{ path }]), /suite attachment limit/);
    writeFileSync(path, Buffer.alloc(ATTACHMENT_SIMPLE_MAX_BYTES + 1));
    const [large] = resolveMailAttachments([{ path }]);
    assert.ok(large);
    assert.equal(large.size, ATTACHMENT_SIMPLE_MAX_BYTES + 1);
    assert.throws(() => fileAttachments([{ path }]), /upload session/);
  });
  it("rejects attachments under ops home and paths with ..", () => {
    const prev = process.env.OPS_HOME;
    const home = mkdtempSync(join(tmpdir(), "ops-home-"));
    process.env.OPS_HOME = home;
    try {
      const secret = join(home, "serve.token");
      writeFileSync(secret, "token");
      assert.throws(() => fileAttachments([{ path: secret }]), /ops home/);
      assert.throws(() => fileAttachments([{ path: `${tmpdir()}/ops-attach/../x.bin` }]), /\.\./);
    } finally {
      if (prev === undefined) delete process.env.OPS_HOME;
      else process.env.OPS_HOME = prev;
    }
  });
  it("allows only Microsoft Outlook hosts for attachment upload URLs", () => {
    const ok =
      "https://outlook.office.com/api/v1.0/Users('u')/Messages('m')/AttachmentSessions('s')?authtoken=x";
    assert.equal(assertAttachmentUploadUrl(ok), ok);
    assert.throws(() => assertAttachmentUploadUrl("http://outlook.office.com/x"), /https/);
    assert.throws(() => assertAttachmentUploadUrl("https://evil.example/x"), /not allowed/);
  });
  it("PUTs attachment chunks with Content-Range headers", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-msgraph-chunk-"));
    const path = join(dir, "blob.bin");
    const size = ATTACHMENT_CHUNK_BYTES + 100;
    writeFileSync(path, Buffer.alloc(size, 7));
    const ranges: string[] = [];
    await putAttachmentChunks(
      "https://outlook.office.com/api/v1.0/AttachmentSessions('s')?authtoken=x",
      path,
      size,
      async (_url, init) => {
        ranges.push(String(init?.headers?.["Content-Range"]));
        assert.equal(init?.method, "PUT");
        assert.equal(init?.headers?.["Content-Type"], "application/octet-stream");
        assert.equal(init?.body?.length, Number(init?.headers?.["Content-Length"]));
        return { ok: true, status: 200, text: async () => "" };
      },
    );
    assert.deepEqual(ranges, [
      `bytes 0-${ATTACHMENT_CHUNK_BYTES - 1}/${size}`,
      `bytes ${ATTACHMENT_CHUNK_BYTES}-${size - 1}/${size}`,
    ]);
  });
  it("fences recipients to allowed domains and their subdomains", () => {
    const pcfg = {
      allowPrivileged: false,
      credentials: { read: { env: {}, args: [] }, write: { env: {}, args: [] } },
      scope: { allowedRecipientDomains: ["Contoso.com"] },
    };
    assert.deepEqual(
      outsideDomains(["ana@contoso.com", "bo@eu.contoso.com", "x@evilcontoso.com"], pcfg),
      ["x@evilcontoso.com"],
    );
    assert.deepEqual(outsideDomains(["x@anything.io"], { ...pcfg, scope: {} }), []);
  });
  it("whoami accepts personal accounts whose connection has no connectedAs", async () => {
    const whoami = msgraph.tools.find((t) => t.name === "msgraph_whoami");
    assert.ok(whoami);
    const prevHome = process.env.OPS_HOME;
    const prevFetch = globalThis.fetch;
    const home = mkdtempSync(join(tmpdir(), "ops-msgraph-whoami-"));
    process.env.OPS_HOME = home;
    try {
      const fakeCtx = {
        provider: {},
        cfg: { execution: { timeoutMs: 30_000 } },
      } as unknown as ToolContext;
      await assert.rejects(
        async () => whoami.run({}, fakeCtx),
        /not signed in|ops msgraph login|msgraph-setup/,
      );

      mkdirSync(join(home, "msgraph"), { recursive: true });
      writeFileSync(
        join(home, "msgraph", "connections.json"),
        JSON.stringify({
          version: 1,
          connections: [
            {
              name: "personal",
              active: true,
              authType: "browser",
              appId: "11111111-1111-1111-1111-111111111111",
              tenant: "common",
              identityName: "",
              identityId: "oid-personal",
              identityTenantId: "",
              scopes: ["https://graph.microsoft.com/.default", "offline_access"],
              accessToken: "test-access-token",
              refreshToken: "test-refresh-token",
              expiresAt: Date.now() + 3_600_000,
              updatedAt: Date.now(),
            },
          ],
        }),
      );
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ displayName: "Ana", mail: "ana@outlook.com" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;

      assert.deepEqual(((await whoami.run({}, fakeCtx)) as { user: unknown }).user, {
        displayName: "Ana",
        mail: "ana@outlook.com",
      });
    } finally {
      globalThis.fetch = prevFetch;
      if (prevHome === undefined) delete process.env.OPS_HOME;
      else process.env.OPS_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
  it("configures pure-Node OAuth2 onboarding without m365 CLI", () => {
    assert.equal(msgraph.bin, "node");
    assert.equal(msgraph.setup, undefined);
    assert.equal(msgraph.cliAbortPatterns, undefined);
    assert.equal(msgraph.shellRules, undefined);
    assert.equal(msgraph.onboarding?.signIn?.command, "ops msgraph login");
    assert.equal(msgraph.onboarding?.skill, "msgraph-setup");
  });
  it("flattens Teams HTML to text", () => {
    assert.equal(
      stripHtml("<p>Hi&nbsp;<b>Ana</b></p><p>a &lt;b&gt; &amp;amp;</p>"),
      "Hi Ana\na <b> &amp;",
    );
  });
});

describe("google recipient scope", () => {
  it("fences recipients to allowed domains and their subdomains", () => {
    const pcfg = {
      allowPrivileged: false,
      credentials: { read: { env: {}, args: [] }, write: { env: {}, args: [] } },
      scope: { allowedRecipientDomains: ["Example.com"] },
    };
    assert.deepEqual(
      googleOutsideDomains(["ana@example.com", "bo@eu.example.com", "x@evilexample.com"], pcfg),
      ["x@evilexample.com"],
    );
    assert.deepEqual(googleOutsideDomains(["x@anything.io"], { ...pcfg, scope: {} }), []);
  });
});

describe("google pickGoogleAccount", () => {
  it("prefers a configured account, else first by email, and skips invalid", () => {
    const accounts = [
      { email: "zeta@example.com", valid: true },
      { email: "alpha@example.com", valid: true },
      { email: "bad@example.com", valid: false },
    ];
    assert.equal(pickGoogleAccount(accounts, "zeta@example.com"), "zeta@example.com");
    assert.equal(pickGoogleAccount(accounts), "alpha@example.com");
    assert.equal(pickGoogleAccount([{ email: "only@example.com", valid: false }]), undefined);
  });
});

describe("aws hideEnvValues", () => {
  it("hides Lambda environment values and ECS container env values", () => {
    const input = {
      Configuration: { Environment: { Variables: { DB_PASSWORD: "x", MODE: "prod" } } },
      containerDefinitions: [{ environment: [{ name: "TOKEN", value: "y" }] }],
    };
    assert.deepEqual(hideEnvValues(input), {
      Configuration: { Environment: { Variables: { DB_PASSWORD: "[hidden]", MODE: "[hidden]" } } },
      containerDefinitions: [{ environment: [{ name: "TOKEN", value: "[hidden]" }] }],
    });
  });
});

function makeInhouseTestJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${payload}.testsig`;
}

describe("inhouse status", () => {
  it("reports live readiness, host, source, and expiry metadata", () => {
    const dir = mkdtempSync(join(tmpdir(), "inhouse-status-"));
    try {
      const nowMs = 1_700_000_000_000;
      const exp = 1_700_003_600;
      const validJwt = makeInhouseTestJwt({ sub: "user_1", iat: 1_700_000_000, exp });

      assert.deepEqual(inhouseStatus({ OPS_HOME: dir }, nowMs), {
        ready: false,
        host: null,
        source: "none",
        expired: false,
        expiresAt: null,
        expiresInSeconds: null,
        staleEnvIgnored: false,
      });
      assert.deepEqual(inhouseStatus({ OPS_HOME: dir, INHOUSE_ACCESS_TOKEN: validJwt }, nowMs), {
        ready: true,
        host: "api.inhouse.ai",
        source: "env",
        expired: false,
        expiresAt: new Date(exp * 1000).toISOString(),
        expiresInSeconds: 3600,
        staleEnvIgnored: false,
      });
      assert.deepEqual(
        inhouseStatus(
          {
            OPS_HOME: dir,
            INHOUSE_ACCESS_TOKEN: validJwt,
            INHOUSE_API_URL: "https://api-dev.inhouse.ai/",
          },
          nowMs,
        ),
        {
          ready: true,
          host: "api-dev.inhouse.ai",
          source: "env",
          expired: false,
          expiresAt: new Date(exp * 1000).toISOString(),
          expiresInSeconds: 3600,
          staleEnvIgnored: false,
        },
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("onboarding points at ops inhouse login and inhouse-setup", () => {
    assert.equal(inhouse.onboarding?.signIn?.command, "ops inhouse login");
    assert.equal(inhouse.onboarding?.skill, "inhouse-setup");
  });
  it("exposes inhouse_thread_reply as a write tool", () => {
    const reply = inhouse.tools.find((t) => t.name === "inhouse_thread_reply");
    assert.ok(reply);
    assert.equal(reply?.tier, "write");
  });
  it("builds the SPA chat/add-message websocket frame", () => {
    assert.equal(websocketBase("https://api.inhouse.ai"), "wss://api.inhouse.ai");
    assert.equal(websocketBase("http://127.0.0.1:8080"), "ws://127.0.0.1:8080");
    const frame = buildAddMessageFrame(
      "thread-1",
      "payment was due 2026-07-05",
      ["stor-1"],
      "abc123",
    );
    assert.deepEqual(frame, {
      action: "chat/add-message",
      payload: {
        thread_id: "thread-1",
        message: "payment was due 2026-07-05",
        reference_doc_storage_ids: ["stor-1"],
      },
      trigger_ws_message_id: "abc123",
    });
  });

  it("uploads via multipart POST when upload_fields exist and PUT otherwise", async () => {
    const dir = mkdtempSync(join(tmpdir(), "inhouse-upload-"));
    const sample = join(dir, "evidence.txt");
    writeFileSync(sample, "hello attachment");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OPS_HOME: join(dir, "ops-home"),
      INHOUSE_ACCESS_TOKEN: makeInhouseTestJwt({
        sub: "user_1",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    };
    const origFetch = globalThis.fetch;
    const calls: { url: string; method: string; body: unknown }[] = [];
    let withFields = true;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ url, method, body: init?.body });
      if (url.endsWith("/api/get-presigned-upload-url")) {
        return new Response(
          JSON.stringify({
            url: "https://s3.example.test/bucket",
            storage_id: "stor-9",
            ...(withFields ? { upload_fields: { key: "uploads/k", policy: "p" } } : {}),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://s3.example.test/bucket") {
        return new Response(null, { status: method === "POST" ? 204 : 200 });
      }
      if (url.endsWith("/api/attachments/stor-9/complete")) {
        return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    try {
      const postRes = await uploadFile(sample, undefined, env);
      assert.deepEqual(postRes, {
        storageId: "stor-9",
        name: "evidence.txt",
        bytes: 16,
        status: "ready",
      });
      assert.equal(calls[1]?.method, "POST");
      const uploadBody = calls[1]?.body;
      assert.ok(uploadBody instanceof FormData);
      const keys = [...uploadBody.keys()];
      assert.deepEqual(keys, ["key", "policy", "file"]);

      calls.length = 0;
      withFields = false;
      const putRes = await uploadFile(sample, "renamed.txt", env);
      assert.deepEqual(putRes, {
        storageId: "stor-9",
        name: "renamed.txt",
        bytes: 16,
        status: "ready",
      });
      assert.equal(calls[1]?.method, "PUT");
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("github empty-repo bootstrap", () => {
  const gitEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    for (const k of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_INDEX_FILE",
      "GIT_COMMON_DIR",
      "GIT_PREFIX",
    ]) {
      delete env[k];
    }
    return env;
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8" }).trim();

  it("extracts owner/repo from HTTPS and SSH GitHub remotes", () => {
    assert.equal(parseGitHubRemote("https://github.com/acme/app.git"), "acme/app");
    assert.equal(parseGitHubRemote("https://github.com/acme/app/"), "acme/app");
    assert.equal(parseGitHubRemote("git@github.com:acme/app.git"), "acme/app");
    assert.equal(parseGitHubRemote("ssh://git@github.com/acme/app"), "acme/app");
    assert.equal(parseGitHubRemote("https://gitlab.example.com/acme/app.git"), undefined);
    assert.equal(parseGitHubRemote("https://token@github.com/acme/app.git"), undefined);
  });

  it("validates local repo root, main branch, and configures matching origin", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-gh-seed-"));
    try {
      await assert.rejects(() => prepareSeedSource("acme/app", "relative/path"), /absolute path/);
      await assert.rejects(
        () => prepareSeedSource("acme/app", join(dir, "missing")),
        /does not exist/,
      );
      await assert.rejects(() => prepareSeedSource("acme/app", dir), /root directory of a local/);

      git(dir, "init", "-b", "dev");
      git(dir, "config", "user.name", "Test User");
      git(dir, "config", "user.email", "test@example.com");
      const nested = join(dir, "sub");
      mkdirSync(nested);
      writeFileSync(join(nested, "README.md"), "hi\n");
      git(dir, "add", ".");
      git(dir, "commit", "-m", "chore: init");

      await assert.rejects(() => prepareSeedSource("acme/app", nested), /root directory/);
      await assert.rejects(() => prepareSeedSource("acme/app", dir), /no `main` branch/);

      git(dir, "branch", "-m", "dev", "main");
      await prepareSeedSource("acme/app", dir);
      assert.equal(git(dir, "remote", "get-url", "origin"), "https://github.com/acme/app.git");

      git(dir, "remote", "set-url", "origin", "git@github.com:acme/other.git");
      await assert.rejects(() => prepareSeedSource("acme/app", dir), /instead of "acme\/app"/);

      git(dir, "remote", "set-url", "origin", "git@github.com:ACME/app.git");
      await prepareSeedSource("acme/app", dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires source only when remote has no branches, and skips seeding when main exists", async () => {
    const bootstrap = github.tools.find((t) => t.name === "github_repo_bootstrap");
    const run = bootstrap?.run;
    assert.ok(run);

    const makeCli = (branches: string[], defaultBranch: string): Cli =>
      (async (args: string[]) => {
        const path = args[0] === "api" ? (args.find((x) => x.startsWith("repos/")) ?? "") : "";
        if (path === "repos/acme/app" && !args.includes("-X")) {
          return { default_branch: defaultBranch, visibility: "private" };
        }
        if (path === "repos/acme/app/branches") return branches.join("\n");
        if (path === "repos/acme/app/git/ref/heads/main") return { object: { sha: "abc123" } };
        if (path === "repos/acme/app/rulesets") return "unavailable";
        return "";
      }) as unknown as Cli;

    await assert.rejects(
      async () => run({ repo: "acme/app" }, { cli: makeCli([], "main") } as unknown as ToolContext),
      /has no branches yet.*Pass `source`/,
    );

    await assert.rejects(
      async () =>
        run({ repo: "acme/app" }, { cli: makeCli(["other"], "other") } as unknown as ToolContext),
      /default branch is "other"/,
    );

    const result = await run(
      { repo: "acme/app", source: join(tmpdir(), "nonexistent-never-touched") },
      { cli: makeCli(["main", "dev"], "main") } as unknown as ToolContext,
    );
    assert.deepEqual((result as { branches: unknown }).branches, {
      created: [],
      existing: ["main", "dev"],
    });
  });
});

describe("github PR edit, default branch, and merged branch delete", () => {
  it("validates branch names and builds PR patch payloads", () => {
    assert.equal(assertValidBranchName("main"), "main");
    assert.equal(assertValidBranchName("octocat/feat/one"), "octocat/feat/one");
    assert.throws(() => assertValidBranchName("../secret"), /Invalid branch name/);
    assert.throws(() => assertValidBranchName("refs/heads/main"), /Invalid branch name/);
    assert.throws(() => assertValidBranchName("/leading"), /Invalid branch name/);

    assert.deepEqual(buildPrPatch({ base: "main", title: "chore: release" }), {
      base: "main",
      title: "chore: release",
    });
    assert.throws(() => buildPrPatch({ base: "bad..ref" }), /Invalid branch name/);
  });

  it("enforces safety guards on branch deletion", () => {
    assert.throws(() => assertBranchDeletable("main", "master", 0), /protected environment branch/);
    assert.throws(() => assertBranchDeletable("Dev", "main", 0), /protected environment branch/);
    assert.throws(() => assertBranchDeletable("master", "master", 0), /current default branch/);
    assert.throws(() => assertBranchDeletable("master", "main", 2), /2 commit\(s\) not yet/);
    assertBranchDeletable("master", "main", 0);
  });

  it("edits PR fields and draft status", async () => {
    const tool = github.tools.find((t) => t.name === "github_pr_edit");
    const run = tool?.run;
    assert.ok(run);

    const calls: { args: string[]; input?: string | undefined }[] = [];
    const cli = (async (args: string[], opts?: { input?: string }) => {
      calls.push({ args, input: opts?.input });
      if (args[0] === "pr" && args[1] === "view") return { number: 1, baseRefName: "main" };
      return {};
    }) as unknown as Cli;

    await assert.rejects(
      async () => run({ repo: "acme/app", number: 1 }, { cli } as unknown as ToolContext),
      /at least one field/,
    );

    const out = await run({ repo: "acme/app", number: 1, base: "main", draft: false }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(out, { number: 1, baseRefName: "main" });
    assert.deepEqual(calls[0]?.args, [
      "api",
      "-X",
      "PATCH",
      "repos/acme/app/pulls/1",
      "--input",
      "-",
    ]);
    assert.equal(calls[0]?.input, '{"base":"main"}');
    assert.deepEqual(calls[1]?.args, ["pr", "ready", "1", "-R", "acme/app"]);
  });

  it("switches repository default branch to an existing branch", async () => {
    const tool = github.tools.find((t) => t.name === "github_repo_set_default_branch");
    const run = tool?.run;
    assert.ok(run);

    let hasMain = false;
    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[1] === "repos/acme/app") return { default_branch: "master" };
      if (args[1] === "repos/acme/app/git/ref/heads/main") {
        if (!hasMain) throw new Error("Not Found");
        return { object: { sha: "abc" } };
      }
      return "";
    }) as unknown as Cli;

    assert.deepEqual(
      await run({ repo: "acme/app", branch: "master" }, { cli } as unknown as ToolContext),
      { repo: "acme/app", defaultBranch: "master", changed: false },
    );

    await assert.rejects(
      async () => run({ repo: "acme/app", branch: "main" }, { cli } as unknown as ToolContext),
      /does not exist/,
    );

    hasMain = true;
    const updated = await run({ repo: "acme/app", branch: "main" }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(updated, {
      repo: "acme/app",
      defaultBranch: "main",
      previousDefaultBranch: "master",
      changed: true,
    });
    assert.ok(calls.some((c) => c[1] === "-X" && c[2] === "PATCH" && c[3] === "repos/acme/app"));
  });

  it("deletes a non-env, non-default branch only when fully merged", async () => {
    const tool = github.tools.find((t) => t.name === "github_branch_delete");
    const run = tool?.run;
    assert.ok(run);

    let defaultBranch = "main";
    let aheadBy = 0;
    const deletedPaths: string[] = [];
    const cli = (async (args: string[]) => {
      if (args[1] === "repos/acme/app") return { default_branch: defaultBranch };
      if (args[1] === "repos/acme/app/git/ref/heads/master") return { object: { sha: "abc" } };
      if (args[1] === `repos/acme/app/compare/${defaultBranch}...master`) {
        return { status: aheadBy === 0 ? "identical" : "ahead", ahead_by: aheadBy };
      }
      if (args[1] === "-X" && args[2] === "DELETE") deletedPaths.push(args[3] ?? "");
      return "";
    }) as unknown as Cli;

    await assert.rejects(
      async () => run({ repo: "acme/app", branch: "dev" }, { cli } as unknown as ToolContext),
      /protected environment branch/,
    );

    defaultBranch = "master";
    await assert.rejects(
      async () => run({ repo: "acme/app", branch: "master" }, { cli } as unknown as ToolContext),
      /current default branch/,
    );

    defaultBranch = "main";
    aheadBy = 1;
    await assert.rejects(
      async () => run({ repo: "acme/app", branch: "master" }, { cli } as unknown as ToolContext),
      /1 commit\(s\) not yet/,
    );

    aheadBy = 0;
    const res = await run({ repo: "acme/app", branch: "master" }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(res, {
      repo: "acme/app",
      deleted: "master",
      comparedTo: "main",
      status: "identical",
    });
    assert.deepEqual(deletedPaths, ["repos/acme/app/git/refs/heads/master"]);
  });

  it("edits repository description, homepage, and topics", async () => {
    assert.deepEqual(
      buildRepoMetadataPatch({ description: "New desc", homepage: "https://example.com" }),
      { description: "New desc", homepage: "https://example.com/" },
    );
    assert.deepEqual(buildRepoMetadataPatch({ homepage: "" }), { homepage: "" });
    assert.throws(
      () => buildRepoMetadataPatch({ homepage: "ftp://example.com" }),
      /http:\/\/ or https:\/\//,
    );
    assert.deepEqual(
      resolveRepoTopics({ addTopics: ["mcp", "ts"], removeTopics: ["legacy"] }, [
        "legacy",
        "agents",
      ]),
      ["agents", "mcp", "ts"],
    );
    assert.throws(
      () => resolveRepoTopics({ topics: Array.from({ length: 21 }, (_, i) => `topic-${i}`) }),
      /at most 20 topics/,
    );

    const tool = github.tools.find((t) => t.name === "github_repo_edit");
    const run = tool?.run;
    assert.ok(run);

    const calls: { args: string[]; input?: string | undefined }[] = [];
    const cli = (async (args: string[], opts?: { input?: string }) => {
      calls.push({ args, input: opts?.input });
      if (args[1] === "-X" && args[2] === "PATCH") {
        const body = JSON.parse(opts?.input ?? "{}") as { description?: string; homepage?: string };
        return { description: body.description ?? null, homepage: body.homepage ?? null };
      }
      if (args[1] === "repos/acme/app/topics") return { names: ["agents", "legacy"] };
      if (args[1] === "-X" && args[2] === "PUT") {
        return JSON.parse(opts?.input ?? "{}") as { names: string[] };
      }
      return {};
    }) as unknown as Cli;

    const merged = await run(
      {
        repo: "acme/app",
        description: "Canonical toolkit",
        addTopics: ["mcp"],
        removeTopics: ["legacy"],
      },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(merged, {
      repo: "acme/app",
      description: "Canonical toolkit",
      homepage: "",
      topics: ["agents", "mcp"],
    });
    assert.deepEqual(calls[0]?.args, ["api", "-X", "PATCH", "repos/acme/app", "--input", "-"]);
    assert.deepEqual(calls[2]?.args, ["api", "-X", "PUT", "repos/acme/app/topics", "--input", "-"]);
    assert.equal(calls[2]?.input, '{"names":["agents","mcp"]}');

    calls.length = 0;
    const replaced = await run({ repo: "acme/app", topics: ["litemcp", "tickit"] }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(replaced, { repo: "acme/app", topics: ["litemcp", "tickit"] });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0]?.args, ["api", "-X", "PUT", "repos/acme/app/topics", "--input", "-"]);
  });

  it("formats promote PR body with first-line summaries and overflow count", () => {
    const body = formatPromoteBody([
      {
        sha: "abcdef1234567890",
        commit: { message: "feat: add auth\n\nCo-authored-by: User <user@example.com>" },
      },
      { sha: "1234567890abcdef", commit: { message: "fix: handle empty state" } },
    ]);
    assert.ok(body.includes("- feat: add auth (abcdef1)"));
    assert.ok(body.includes("- fix: handle empty state (1234567)"));
    assert.ok(!body.includes("example.com"));
    assert.ok(!body.includes("more commit"));

    const many = Array.from({ length: 32 }, (_, i) => ({
      sha: `100000${i}abcdef`,
      commit: { message: `chore: item ${i + 1}` },
    }));
    const truncated = formatPromoteBody(many);
    assert.ok(truncated.includes("- chore: item 30 (1000002)"));
    assert.ok(!truncated.includes("chore: item 31"));
    assert.ok(truncated.includes("2 more commits"));
  });

  it("returns undefined from ensurePromotePr when ahead_by <= 0 or main is missing", async () => {
    const zeroCli = (async () => ({ ahead_by: 0, commits: [] })) as unknown as Cli;
    assert.equal(await ensurePromotePr(zeroCli, "acme/app"), undefined);

    const missingMainCli = (async () => {
      throw new Error("gh: Not Found (HTTP 404)");
    }) as unknown as Cli;
    assert.equal(await ensurePromotePr(missingMainCli, "acme/app"), undefined);
  });

  it("creates, updates, and skips unchanged promote PR when merging into dev", async () => {
    const tool = github.tools.find((t) => t.name === "github_pr_merge");
    const run = tool?.run;
    assert.ok(run);

    const calls: string[][] = [];
    let openPrs: { number: number; url: string; body: string }[] = [];
    let compareCommits = [
      { sha: "1111111aaaaaa", commit: { message: "feat: first feature\n\ndetails" } },
    ];

    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "dev",
          headRefName: "alice/feat/first",
          headRefOid: "deadbeef",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
        };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return JSON.stringify([{ name: "ci", bucket: "pass" }]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged pull request #10";
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/compare/main...dev") {
        return { ahead_by: compareCommits.length, commits: compareCommits };
      }
      if (args[0] === "pr" && args[1] === "list") {
        return openPrs;
      }
      if (args[0] === "pr" && args[1] === "create") {
        return "https://github.com/acme/app/pull/11\n";
      }
      if (args[0] === "pr" && args[1] === "edit") {
        return "https://github.com/acme/app/pull/11\n";
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const firstOut = await run({ repo: "acme/app", number: 10 }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(firstOut, {
      merged: "Merged pull request #10",
      promotePr: {
        number: 11,
        url: "https://github.com/acme/app/pull/11",
        action: "created",
      },
      watchCommand: "ops github pr-wait acme/app#11",
    });
    const createCall = calls.find((c) => c[0] === "pr" && c[1] === "create");
    assert.ok(createCall);
    assert.ok(!createCall.includes("--draft"));
    assert.ok(createCall.includes("chore: release"));
    const bodyIdx = createCall.indexOf("--body");
    assert.ok(bodyIdx >= 0);
    const createdBody = createCall[bodyIdx + 1] ?? "";
    assert.ok(createdBody.includes("- feat: first feature (1111111)"));

    // Second merge into dev with an existing promote PR updates its body without creating a duplicate.
    calls.length = 0;
    openPrs = [{ number: 11, url: "https://github.com/acme/app/pull/11", body: createdBody }];
    compareCommits = [
      ...compareCommits,
      { sha: "2222222bbbbbb", commit: { message: "fix: second change" } },
    ];
    const secondOut = await run({ repo: "acme/app", number: 12 }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(secondOut, {
      merged: "Merged pull request #10",
      promotePr: {
        number: 11,
        url: "https://github.com/acme/app/pull/11",
        action: "updated",
      },
      watchCommand: "ops github pr-wait acme/app#11",
    });
    assert.equal(
      calls.some((c) => c[0] === "pr" && c[1] === "create"),
      false,
    );
    const editCall = calls.find((c) => c[0] === "pr" && c[1] === "edit");
    assert.ok(editCall);
    const updatedBody = editCall[editCall.indexOf("--body") + 1] ?? "";
    assert.ok(updatedBody.includes("- fix: second change (2222222)"));

    // Merging again when the promote PR body already matches skips pr edit.
    calls.length = 0;
    openPrs = [{ number: 11, url: "https://github.com/acme/app/pull/11", body: updatedBody }];
    const unchangedOut = await run({ repo: "acme/app", number: 13 }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(unchangedOut, {
      merged: "Merged pull request #10",
      promotePr: {
        number: 11,
        url: "https://github.com/acme/app/pull/11",
        action: "unchanged",
      },
      watchCommand: "ops github pr-wait acme/app#11",
    });
    assert.equal(
      calls.some((c) => c[0] === "pr" && c[1] === "edit"),
      false,
    );
    assert.equal(
      calls.some((c) => c[0] === "pr" && c[1] === "create"),
      false,
    );
  });

  it("does not invoke ensurePromotePr when merging into main", async () => {
    const tool = github.tools.find((t) => t.name === "github_pr_merge");
    const run = tool?.run;
    assert.ok(run);

    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "main",
          headRefName: "dev",
          headRefOid: "cafebabe",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
        };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return JSON.stringify([{ name: "ci", bucket: "pass" }]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged pull request #11";
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const out = await run({ repo: "acme/app", number: 11 }, {
      cli,
    } as unknown as ToolContext);
    assert.equal(out, "Merged pull request #11");
    assert.equal(
      calls.some((c) => c[0] === "api" || c[1] === "list" || c[1] === "create"),
      false,
    );
  });

  it("returns merge result with promotePrError when promote PR creation fails", async () => {
    const tool = github.tools.find((t) => t.name === "github_pr_merge");
    const run = tool?.run;
    assert.ok(run);

    const cli = (async (args: string[]) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "dev",
          headRefName: "alice/fix/bug",
          headRefOid: "feedface",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
        };
      }
      if (args[0] === "pr" && args[1] === "checks") {
        return JSON.stringify([{ name: "ci", bucket: "pass" }]);
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Merged pull request #14";
      }
      if (args[0] === "api" && args[1] === "repos/acme/app/compare/main...dev") {
        return {
          ahead_by: 1,
          commits: [{ sha: "3333333cccccc", commit: { message: "fix: bug" } }],
        };
      }
      if (args[0] === "pr" && args[1] === "list") {
        return [];
      }
      if (args[0] === "pr" && args[1] === "create") {
        throw new Error("pull request creation blocked");
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const out = await run({ repo: "acme/app", number: 14 }, {
      cli,
    } as unknown as ToolContext);
    assert.deepEqual(out, {
      merged: "Merged pull request #14",
      promotePrError: "pull request creation blocked",
    });
  });

  it("enables and disables github_pr_auto_merge under GitOps rules and explains missing repo auto-merge", async () => {
    const tool = github.tools.find((t) => t.name === "github_pr_auto_merge");
    const run = tool?.run;
    assert.ok(run);

    const calls: string[][] = [];
    const cli = (async (args: string[]) => {
      calls.push(args);
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "dev",
          headRefName: "alice/feat/waiter",
          headRefOid: "deadbeef",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
        };
      }
      if (args[0] === "pr" && args[1] === "merge") {
        return "Auto-merge updated";
      }
      throw new Error(`Unexpected cli call: ${args.join(" ")}`);
    }) as unknown as Cli;

    const enabled = await run(
      { repo: "acme/app", number: 15, method: "auto", deleteBranch: true, disable: false },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(enabled, {
      enabled: true,
      repo: "acme/app",
      number: 15,
      method: "squash",
      output: "Auto-merge updated",
    });
    assert.ok(calls.some((c) => c.includes("--auto") && c.includes("--squash")));

    const disabled = await run(
      { repo: "acme/app", number: 15, method: "auto", deleteBranch: true, disable: true },
      { cli } as unknown as ToolContext,
    );
    assert.deepEqual(disabled, {
      disabled: true,
      repo: "acme/app",
      number: 15,
      output: "Auto-merge updated",
    });
    assert.ok(calls.some((c) => c.includes("--disable-auto")));

    const deniedCli = (async (args: string[]) => {
      if (args[0] === "pr" && args[1] === "view") {
        return {
          baseRefName: "dev",
          headRefName: "alice/feat/waiter",
          headRefOid: "deadbeef",
          isDraft: false,
          state: "OPEN",
          reviewDecision: "",
        };
      }
      throw new Error("Pull request Auto merge is not allowed for this repository");
    }) as unknown as Cli;
    await assert.rejects(
      async () =>
        await run(
          { repo: "acme/app", number: 15, method: "auto", deleteBranch: true, disable: false },
          { cli: deniedCli } as unknown as ToolContext,
        ),
      /ops github pr-wait acme\/app#15/,
    );
  });
});

describe("ops-github shellRules", () => {
  const rules = github.shellRules ?? [];
  const evaluate = (cmd: string) => evaluateShell(normalizeCommand(cmd), rules);

  it("denies raw gh commands covered by ops-github MCP and redirects to MCP tools", () => {
    for (const cmd of [
      "gh pr list",
      "gh pr view",
      "gh pr create",
      "gh run list",
      "gh issue list",
      "gh release list",
      "gh search code",
      "gh api repos/o/r",
      "gh pr merge --squash",
    ]) {
      const res = evaluate(cmd);
      assert.equal(res.permission, "deny", cmd);
      const ids = res.matches.map((m) => m.id);
      assert.ok(ids.includes("gh-use-mcp"), cmd);
      assert.match(
        res.matches.find((m) => m.id === "gh-use-mcp")?.reason ?? "",
        /ops-github MCP tools/,
        cmd,
      );
    }

    const repoDelete = evaluate("gh repo delete");
    assert.equal(repoDelete.permission, "deny");
    assert.ok(repoDelete.matches.some((m) => m.id === "gh-repo-delete"));

    const mergeAdmin = evaluate("gh pr merge 12 --admin");
    assert.equal(mergeAdmin.permission, "deny");
    assert.ok(mergeAdmin.matches.some((m) => m.id === "gh-merge-admin"));
  });

  it("allows setup/version checks and keeps secret mutations at ask without gh-use-mcp", () => {
    for (const cmd of ["gh auth status", "gh --version"]) {
      const res = evaluate(cmd);
      assert.equal(res.permission, "allow", cmd);
      assert.deepEqual(res.matches, [], cmd);
    }

    const secretSet = evaluate("gh.exe secret set");
    assert.equal(secretSet.permission, "ask");
    assert.deepEqual(
      secretSet.matches.map((m) => m.id),
      ["gh-secret"],
    );
  });
});
