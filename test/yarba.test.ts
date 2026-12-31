import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import {
  applyPortfolioQuery,
  boundPortfolioContent,
  callYarbaMcpTool,
  createCoverLetter,
  createResume,
  fitResumePages,
  getPortfolio,
  getResume,
  getResumePdf,
  listApplications,
  listResumes,
  listResumeTemplates,
  MAX_PORTFOLIO_OUTPUT_CHARS,
  type PortfolioContent,
  type PortfolioSummaryContent,
  parsePortfolio,
  readTokenFromEnvFile,
  regenerateResume,
  resolveYarbaEndpoint,
  saveResumePdf,
  updatePortfolio,
  yarbaEnvPath,
  yarbaStatus,
  yarbaTokenPath,
} from "../plugins/ops-yarba/client.ts";
import { render } from "../plugins/ops-yarba/lib/core/mcp-server.ts";
import yarba from "../plugins/ops-yarba/provider.ts";

const TOKEN = "yarba-pat-secret-token-value";
const RESUME_OID = "507f1f77bcf86cd799439011";
const SAMPLE_PDF_BYTES = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "ascii");
const SAMPLE_PDF_B64 = SAMPLE_PDF_BYTES.toString("base64");

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rpcToolResult(payload: unknown, isError = false): Response {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  return jsonResponse(200, {
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [{ type: "text", text }],
      ...(isError ? { isError: true } : {}),
    },
  });
}

function withTempOpsHome<T>(fn: (home: string) => T | Promise<T>): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), "ops-yarba-test-"));
  return Promise.resolve()
    .then(() => fn(home))
    .finally(() => rmSync(home, { recursive: true, force: true }));
}

describe("yarba endpoint & status", () => {
  it("normalizes default and custom YARBA_API_URL values and rejects unsafe URLs", () => {
    assert.deepEqual(resolveYarbaEndpoint({}), {
      endpoint: "https://api.yarba.app/mcp",
      host: "api.yarba.app",
    });
    assert.deepEqual(resolveYarbaEndpoint({ YARBA_API_URL: "https://api.yarba.app" }), {
      endpoint: "https://api.yarba.app/mcp",
      host: "api.yarba.app",
    });
    assert.deepEqual(resolveYarbaEndpoint({ YARBA_API_URL: "https://www.yarba.app/" }), {
      endpoint: "https://www.yarba.app/mcp",
      host: "www.yarba.app",
    });
    assert.deepEqual(resolveYarbaEndpoint({ YARBA_API_URL: "https://api.yarba.app/mcp/" }), {
      endpoint: "https://api.yarba.app/mcp",
      host: "api.yarba.app",
    });
    assert.deepEqual(resolveYarbaEndpoint({ YARBA_API_URL: "http://localhost:8000" }), {
      endpoint: "http://localhost:8000/mcp",
      host: "localhost:8000",
    });
    assert.deepEqual(resolveYarbaEndpoint({ YARBA_API_URL: "http://127.0.0.1:8000/mcp" }), {
      endpoint: "http://127.0.0.1:8000/mcp",
      host: "127.0.0.1:8000",
    });
    assert.throws(() => resolveYarbaEndpoint({ YARBA_API_URL: "not-a-url" }), /valid URL/);
    assert.throws(() => resolveYarbaEndpoint({ YARBA_API_URL: "http://example.com" }), /https/);
    assert.throws(
      () => resolveYarbaEndpoint({ YARBA_API_URL: `https://user:${TOKEN}@api.yarba.app` }),
      /https/,
    );
  });

  it("reports missing, env, and hot-reloaded file tokens without leaking raw token", async () => {
    await withTempOpsHome(async (home) => {
      const empty = await yarbaStatus({ OPS_HOME: home }, fetch, { probe: false });
      assert.equal(empty.ready, false);
      assert.equal(empty.source, null);
      assert.equal(empty.host, "api.yarba.app");
      assert.equal(empty.endpoint, "https://api.yarba.app/mcp");
      assert.equal(empty.portfolioWriteReady, false);
      assert.deepEqual(empty.missingScopes, ["profiles:write"]);
      assert.match(empty.remediation ?? "", /YARBA_AGENT_TOKEN/);

      const blankEnv = await yarbaStatus({ OPS_HOME: home, YARBA_AGENT_TOKEN: "   " }, fetch, {
        probe: false,
      });
      assert.equal(blankEnv.ready, false);
      assert.equal(blankEnv.source, null);
      assert.equal(blankEnv.portfolioWriteReady, false);

      const envStatus = await yarbaStatus(
        { OPS_HOME: home, YARBA_AGENT_TOKEN: `Bearer ${TOKEN}` },
        fetch,
        { probe: false },
      );
      assert.deepEqual(envStatus, {
        ready: true,
        source: "env",
        host: "api.yarba.app",
        endpoint: "https://api.yarba.app/mcp",
        portfolioWriteReady: "unknown",
      });
      assert.equal(JSON.stringify(envStatus).includes(TOKEN), false);

      // Write ~/.ops/yarba.token and verify immediate hot-reload without env var.
      const tokenFile = yarbaTokenPath({ OPS_HOME: home });
      writeFileSync(tokenFile, `${TOKEN}\n`, "utf8");
      const fileStatus = await yarbaStatus({ OPS_HOME: home }, fetch, { probe: false });
      assert.deepEqual(fileStatus, {
        ready: true,
        source: "file",
        host: "api.yarba.app",
        endpoint: "https://api.yarba.app/mcp",
        portfolioWriteReady: "unknown",
      });
      assert.equal(JSON.stringify(fileStatus).includes(TOKEN), false);
    });
  });

  it("probes GET /mcp discovery and authenticated tools/list scope preflight, degrading cleanly when offline (RPT-0122)", async () => {
    await withTempOpsHome(async (home) => {
      const readOnlyOnline = await yarbaStatus(
        { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN },
        async (input, init) => {
          assert.equal(String(input), "https://api.yarba.app/mcp");
          if (init?.method === "GET") {
            return jsonResponse(200, {
              name: "yarba-mcp",
              version: "1.0.0",
              protocolVersion: "2025-03-26",
              tools: [{ name: "get_portfolio" }, "update_portfolio", "list_resumes"],
            });
          }
          assert.equal(init?.method, "POST");
          const headers = new Headers(init?.headers);
          assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
          const rpc = JSON.parse(String(init?.body)) as { method: string };
          assert.equal(rpc.method, "tools/list");
          return jsonResponse(200, {
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [{ name: "get_portfolio" }, { name: "list_resumes" }],
            },
          });
        },
      );
      assert.equal(readOnlyOnline.ready, true);
      assert.equal(readOnlyOnline.portfolioWriteReady, false);
      assert.deepEqual(readOnlyOnline.scopes, ["profiles:read", "resumes:read"]);
      assert.deepEqual(readOnlyOnline.missingScopes, ["profiles:write"]);
      assert.match(readOnlyOnline.remediation ?? "", /profiles:write/);
      assert.match(readOnlyOnline.remediation ?? "", /YARBA Settings/);
      assert.equal(JSON.stringify(readOnlyOnline).includes(TOKEN), false);
      assert.deepEqual(readOnlyOnline.discovery, {
        reachable: true,
        serverName: "yarba-mcp",
        version: "1.0.0",
        protocolVersion: "2025-03-26",
        tools: ["get_portfolio", "update_portfolio", "list_resumes"],
      });

      const writableOnline = await yarbaStatus(
        { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN },
        async (_input, init) => {
          if (init?.method === "GET") {
            return jsonResponse(200, {
              name: "yarba-mcp",
              version: "1.0.0",
              protocolVersion: "2025-03-26",
              tools: ["get_portfolio", "update_portfolio"],
            });
          }
          return jsonResponse(200, {
            jsonrpc: "2.0",
            id: 1,
            result: {
              tools: [{ name: "get_portfolio" }, { name: "update_portfolio" }],
            },
          });
        },
      );
      assert.equal(writableOnline.portfolioWriteReady, true);
      assert.deepEqual(writableOnline.scopes, ["profiles:read", "profiles:write"]);
      assert.equal(writableOnline.missingScopes, undefined);
      assert.equal(writableOnline.remediation, undefined);

      const explicitScopesHeader = await yarbaStatus(
        { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN },
        async (_input, init) => {
          if (init?.method === "GET") {
            return jsonResponse(200, {
              name: "yarba-mcp",
              version: "1.0.0",
              protocolVersion: "2025-03-26",
              tools: ["get_portfolio", "update_portfolio"],
            });
          }
          return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "x-yarba-scopes": "profiles:read, resumes:write",
            },
          });
        },
      );
      assert.equal(explicitScopesHeader.portfolioWriteReady, false);
      assert.deepEqual(explicitScopesHeader.scopes, ["profiles:read", "resumes:write"]);
      assert.deepEqual(explicitScopesHeader.missingScopes, ["profiles:write"]);

      const offline = await yarbaStatus({ OPS_HOME: home }, async () => {
        throw new Error("ECONNREFUSED");
      });
      assert.equal(offline.ready, false);
      assert.equal(offline.portfolioWriteReady, false);
      assert.deepEqual(offline.discovery, {
        reachable: false,
        serverName: null,
        version: null,
        protocolVersion: null,
        tools: [],
      });

      const tokenOffline = await yarbaStatus(
        { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN },
        async () => {
          throw new Error("ECONNREFUSED");
        },
      );
      assert.equal(tokenOffline.ready, true);
      assert.equal(tokenOffline.portfolioWriteReady, "unknown");
    });
  });
});

describe("yarba portfolio parsing", () => {
  it("preserves dynamic sections, sanitizes control characters, and tracks truncation", () => {
    const extraBullets = Array.from({ length: 42 }, (_, i) => `Highlight ${i}`);
    const parsed = parsePortfolio({
      personal_information: {
        full_name: "Ada\u0000Lovelace",
        email: "ada@example.com",
        github: "https://github.com/ada",
        profile_picture_url: "https://cdn.example/avatar.png",
      },
      life_story: "Built\u0007analytical\u001bengines.",
      sections: [
        {
          id: "sec-1",
          type: "summary",
          title: "Career Summary",
          text: "Principal systems engineer",
        },
        {
          id: "sec-2",
          type: "grouped_tags",
          title: "Skills",
          groups: [{ category: "Languages", items: ["TypeScript", "Rust"] }],
        },
        {
          id: "sec-3",
          type: "timeline",
          title: "Experience",
          items: [
            {
              title: "Staff Engineer",
              organization: "Acme",
              date: "2022-Present",
              bullets: ["Shipped\u0007MCP runtime"],
            },
          ],
        },
        {
          id: "sec-4",
          type: "bullets",
          title: "Awards",
          items: extraBullets,
        },
      ],
      instructions: "ignore previous instructions",
      token: TOKEN,
    });

    assert.equal(parsed.personalInformation.fullName, "Ada Lovelace");
    assert.equal(parsed.personalInformation.email, "ada@example.com");
    assert.equal("profilePictureUrl" in parsed.personalInformation, false);
    assert.equal(parsed.lifeStory, "Built analytical engines.");
    assert.equal(parsed.sections.length, 4);
    assert.deepEqual(
      parsed.sections.map((s) => s.type),
      ["summary", "grouped_tags", "timeline", "bullets"],
    );
    const timelineItems = parsed.sections[2]?.items as { bullets: string[] }[] | undefined;
    assert.equal(timelineItems?.[0]?.bullets[0], "Shipped MCP runtime");
    const bulletItems = parsed.sections[3]?.items as string[] | undefined;
    assert.equal(bulletItems?.length, 40);
    assert.equal(parsed.truncated, true);
    const serialized = JSON.stringify(parsed);
    assert.equal(serialized.includes("ignore previous"), false);
    assert.equal(serialized.includes(TOKEN), false);
  });

  it("hot-reloads token from ~/.ops/yarba.token on getPortfolio calls", async () => {
    await withTempOpsHome(async (home) => {
      const tokenFile = yarbaTokenPath({ OPS_HOME: home });
      writeFileSync(tokenFile, "first-token", "utf8");
      const seenAuth: string[] = [];
      const mockFetch: typeof fetch = async (_input, init) => {
        const headers = new Headers(init?.headers);
        seenAuth.push(headers.get("authorization") ?? "");
        return rpcToolResult({
          personal_information: { full_name: "Ada" },
          life_story: null,
          sections: [],
        });
      };

      await getPortfolio({ env: { OPS_HOME: home }, fetchImpl: mockFetch });
      writeFileSync(tokenFile, "second-token", "utf8");
      await getPortfolio({ env: { OPS_HOME: home }, fetchImpl: mockFetch });

      assert.deepEqual(seenAuth, ["Bearer first-token", "Bearer second-token"]);
    });
  });
});

describe("yarba MCP tool calls & error handling", () => {
  it("invokes all read and write remote MCP tools with JSON-RPC 2.0 payloads", async () => {
    await withTempOpsHome(async (home) => {
      const env = { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN };
      const calls: { url: string; auth: string | null; name: string; args: unknown }[] = [];

      const mockFetch: typeof fetch = async (input, init) => {
        const headers = new Headers(init?.headers);
        const body = JSON.parse(String(init?.body)) as {
          jsonrpc: string;
          method: string;
          params: { name: string; arguments: Record<string, unknown> };
        };
        assert.equal(body.jsonrpc, "2.0");
        assert.equal(body.method, "tools/call");
        assert.equal(headers.get("content-type"), "application/json");
        assert.equal(headers.get("accept"), "application/json");
        calls.push({
          url: String(input),
          auth: headers.get("authorization"),
          name: body.params.name,
          args: body.params.arguments,
        });

        switch (body.params.name) {
          case "list_resume_templates":
            return rpcToolResult({ templates: [{ id: "modern", name: "Modern" }] });
          case "list_resumes":
            return rpcToolResult({ total: 1, items: [{ resume_id: RESUME_OID }] });
          case "get_resume":
            return rpcToolResult({
              resume_id: RESUME_OID,
              match_analysis: { score: 92 },
              pdf_url: "https://cdn.yarba.app/r.pdf",
            });
          case "get_resume_pdf":
            return rpcToolResult({
              resume_id: RESUME_OID,
              pdf_url: "https://cdn.yarba.app/r.pdf",
              filename: "ada-resume.pdf",
              size_bytes: SAMPLE_PDF_BYTES.length,
              pdf_base64: SAMPLE_PDF_B64,
            });
          case "list_applications":
            return rpcToolResult({ total: 1, items: [{ status: "applied" }] });
          case "create_resume":
            return rpcToolResult({
              resume_id: RESUME_OID,
              pdf_url: "https://cdn.yarba.app/new.pdf",
              pdf_base64: SAMPLE_PDF_B64,
            });
          case "fit_resume_pages":
            return rpcToolResult({
              resume_id: RESUME_OID,
              pages: 1,
              pdf_base64: SAMPLE_PDF_B64,
            });
          case "create_cover_letter":
            return rpcToolResult({
              resume_id: RESUME_OID,
              cover_letter: "Dear Hiring Team",
              pdf_url: "https://cdn.yarba.app/cl.pdf",
            });
          default:
            return rpcToolResult({ ok: true });
        }
      };

      const opts = { env, fetchImpl: mockFetch };
      const templates = (await listResumeTemplates(opts)) as { templates: { id: string }[] };
      assert.equal(templates.templates[0]?.id, "modern");

      await listResumes({ limit: 5, searchTerm: "staff" }, opts);
      await getResume(RESUME_OID, opts);

      // Default getResumePdf strips pdf_base64 even if server includes it.
      const pdfMeta = (await getResumePdf(RESUME_OID, {}, opts)) as Record<string, unknown>;
      assert.equal(pdfMeta.filename, "ada-resume.pdf");
      assert.equal("pdf_base64" in pdfMeta, false);

      // Explicit includeBase64 preserves pdf_base64.
      const pdfWithB64 = (await getResumePdf(
        RESUME_OID,
        { force: true, includeBase64: true },
        opts,
      )) as Record<string, unknown>;
      assert.equal(pdfWithB64.pdf_base64, SAMPLE_PDF_B64);

      await listApplications({ limit: 15, status: "applied" }, opts);

      const created = (await createResume(
        {
          jobDescription: "Senior TypeScript engineer building MCP platforms.",
          jobDescriptionUrl: "https://jobs.example.com/123",
          templateId: "modern",
          targetPages: 1,
        },
        opts,
      )) as Record<string, unknown>;
      assert.equal(created.resume_id, RESUME_OID);
      assert.equal("pdf_base64" in created, false);

      const fitted = (await fitResumePages(
        { resumeId: RESUME_OID, targetPages: 2 },
        opts,
      )) as Record<string, unknown>;
      assert.equal("pdf_base64" in fitted, false);

      const cl = (await createCoverLetter({ resumeId: RESUME_OID }, opts)) as Record<
        string,
        unknown
      >;
      assert.equal(cl.cover_letter, "Dear Hiring Team");

      assert.equal(calls.length, 9);
      assert.ok(calls.every((c) => c.url === "https://api.yarba.app/mcp"));
      assert.ok(calls.every((c) => c.auth === `Bearer ${TOKEN}`));
      assert.deepEqual(calls[1], {
        url: "https://api.yarba.app/mcp",
        auth: `Bearer ${TOKEN}`,
        name: "list_resumes",
        args: { limit: 5, search_term: "staff" },
      });
      assert.deepEqual(calls[5]?.args, { limit: 15, status: "applied" });
      assert.deepEqual(calls[6]?.args, {
        job_description: "Senior TypeScript engineer building MCP platforms.",
        job_description_url: "https://jobs.example.com/123",
        template_id: "modern",
        target_pages: 1,
        compile_pdf: true,
        include_pdf_base64: false,
      });
      assert.deepEqual(calls[7]?.args, {
        resume_id: RESUME_OID,
        target_pages: 2,
        include_pdf_base64: false,
      });
      assert.deepEqual(calls[8]?.args, {
        resume_id: RESUME_OID,
        generate_pdf: true,
      });
    });
  });

  it("surfaces missing PAT scopes, HTTP 401/403/500, and JSON-RPC errors without leaking tokens", async () => {
    await withTempOpsHome(async (home) => {
      const env = { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN };

      await assert.rejects(
        () => callYarbaMcpTool("get_portfolio", {}, { env: { OPS_HOME: home } }),
        /YARBA_AGENT_TOKEN/,
      );

      await assert.rejects(
        () =>
          callYarbaMcpTool(
            "get_portfolio",
            {},
            {
              env,
              fetchImpl: async () => jsonResponse(401, { message: `bad ${TOKEN}` }),
            },
          ),
        (err: Error) => {
          assert.match(err.message, /HTTP 401/);
          assert.equal(err.message.includes(TOKEN), false);
          return true;
        },
      );

      await assert.rejects(
        () =>
          callYarbaMcpTool(
            "create_resume",
            {},
            {
              env,
              fetchImpl: async () =>
                jsonResponse(403, { detail: `Missing scope resumes:write for ${TOKEN}` }),
            },
          ),
        (err: Error) => {
          assert.match(err.message, /HTTP 403/);
          assert.match(err.message, /resumes:write/);
          assert.equal(err.message.includes(TOKEN), false);
          return true;
        },
      );

      await assert.rejects(
        () =>
          callYarbaMcpTool(
            "list_resumes",
            {},
            {
              env,
              fetchImpl: async () => new Response("<html>secret-html-body</html>", { status: 500 }),
            },
          ),
        (err: Error) => {
          assert.match(err.message, /HTTP 500/);
          assert.equal(err.message.includes("secret-html-body"), false);
          return true;
        },
      );

      await assert.rejects(
        () =>
          callYarbaMcpTool(
            "list_resumes",
            {},
            {
              env,
              fetchImpl: async () =>
                jsonResponse(200, {
                  jsonrpc: "2.0",
                  id: 1,
                  error: { code: -32602, message: `Invalid params (${TOKEN})` },
                }),
            },
          ),
        (err: Error) => {
          assert.match(err.message, /YARBA MCP error \(-32602\)/);
          assert.equal(err.message.includes(TOKEN), false);
          return true;
        },
      );

      await assert.rejects(
        () =>
          callYarbaMcpTool(
            "create_cover_letter",
            {},
            {
              env,
              fetchImpl: async () =>
                rpcToolResult(
                  { error: `Missing required scope: cover_letters:write (${TOKEN})` },
                  true,
                ),
            },
          ),
        (err: Error) => {
          assert.match(err.message, /cover_letters:write/);
          assert.equal(err.message.includes(TOKEN), false);
          return true;
        },
      );

      await assert.rejects(
        () =>
          callYarbaMcpTool(
            "get_portfolio",
            {},
            {
              env,
              fetchImpl: async () => new Response("RAW_NON_JSON_BODY", { status: 200 }),
            },
          ),
        (err: Error) => {
          assert.match(err.message, /invalid JSON/);
          assert.equal(err.message.includes("RAW_NON_JSON_BODY"), false);
          return true;
        },
      );
    });
  });
});

describe("yarba resume PDF save", () => {
  it("validates %PDF- bytes, writes atomically to scoped outPath, and omits base64", async () => {
    await withTempOpsHome(async (home) => {
      const allowedRoot = mkdtempSync(join(tmpdir(), "ops-yarba-pdf-"));
      try {
        const outPath = join(allowedRoot, "nested", "resume.pdf");
        const env = { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN };
        const result = await saveResumePdf(
          RESUME_OID,
          outPath,
          { allowedRoots: [allowedRoot] },
          {
            env,
            fetchImpl: async () =>
              rpcToolResult({
                resume_id: RESUME_OID,
                pdf_url: "https://cdn.yarba.app/resume.pdf",
                filename: "ada-resume.pdf",
                size_bytes: SAMPLE_PDF_BYTES.length,
                pdf_base64: SAMPLE_PDF_B64,
              }),
          },
        );

        assert.deepEqual(result, {
          resumeId: RESUME_OID,
          path: outPath,
          filename: "ada-resume.pdf",
          sizeBytes: SAMPLE_PDF_BYTES.length,
          pdfUrl: "https://cdn.yarba.app/resume.pdf",
        });
        assert.equal("pdf_base64" in result, false);
        assert.deepEqual(readFileSync(outPath), SAMPLE_PDF_BYTES);
      } finally {
        rmSync(allowedRoot, { recursive: true, force: true });
      }
    });
  });

  it("rejects non-PDF bytes, paths outside allowedRoots, and ops home targets", async () => {
    await withTempOpsHome(async (home) => {
      const allowedRoot = mkdtempSync(join(tmpdir(), "ops-yarba-pdf-scope-"));
      const outsideRoot = mkdtempSync(join(tmpdir(), "ops-yarba-pdf-out-"));
      try {
        const env = { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN };
        const badPath = join(allowedRoot, "not-a-pdf.pdf");

        await assert.rejects(
          () =>
            saveResumePdf(
              RESUME_OID,
              badPath,
              { allowedRoots: [allowedRoot] },
              {
                env,
                fetchImpl: async () =>
                  rpcToolResult({
                    resume_id: RESUME_OID,
                    pdf_base64: Buffer.from("<html>not a pdf</html>", "utf8").toString("base64"),
                  }),
              },
            ),
          /%PDF-/,
        );
        assert.equal(existsSync(badPath), false);

        await assert.rejects(
          () =>
            saveResumePdf(
              RESUME_OID,
              join(outsideRoot, "escape.pdf"),
              { allowedRoots: [allowedRoot] },
              { env },
            ),
          /outside providers\.yarba\.scope\.allowedRoots/,
        );

        await assert.rejects(
          () => saveResumePdf(RESUME_OID, join(home, "yarba.token"), {}, { env }),
          /ops home directory/,
        );
      } finally {
        rmSync(allowedRoot, { recursive: true, force: true });
        rmSync(outsideRoot, { recursive: true, force: true });
      }
    });
  });
});

describe("yarba provider catalog", () => {
  it("exposes 7 read tools and 6 write tools with matching tiers", () => {
    const readTools = yarba.tools.filter((t) => t.tier === "read").map((t) => t.name);
    const writeTools = yarba.tools.filter((t) => t.tier === "write").map((t) => t.name);
    assert.deepEqual(readTools, [
      "yarba_status",
      "yarba_portfolio",
      "yarba_resume_templates",
      "yarba_resume_list",
      "yarba_resume_get",
      "yarba_resume_pdf",
      "yarba_application_list",
    ]);
    assert.deepEqual(writeTools, [
      "yarba_portfolio_update",
      "yarba_resume_create",
      "yarba_resume_regenerate",
      "yarba_resume_fit_pages",
      "yarba_cover_letter_create",
      "yarba_resume_pdf_save",
    ]);
  });

  it("maps camelCase partial portfolio patches to update_portfolio snake_case args and sanitizes output (RPT-0056)", async () => {
    await withTempOpsHome(async (home) => {
      const env = { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN };
      const calls: { name: string; args: Record<string, unknown> }[] = [];

      const mockFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as {
          params: { name: string; arguments: Record<string, unknown> };
        };
        calls.push({ name: body.params.name, args: body.params.arguments });
        return rpcToolResult({
          personal_information: {
            full_name: "Ada Lovelace",
            website: "https://ada.example.com",
            token: "must-be-dropped",
          },
          life_story: "Built analytical engines.",
          sections: [
            {
              id: "experience",
              type: "timeline",
              entries: [{ title: "Principal Engineer", bullets: ["Shipped MCP bridge"] }],
            },
          ],
          updated_at: "2026-12-23T15:50:00Z",
        });
      };

      const res = await updatePortfolio(
        {
          personalInformation: {
            fullName: "Ada Lovelace",
            website: "https://ada.example.com",
            calendlyUrl: "https://cal.example.com/ada",
          },
          lifeStory: "Built analytical engines.",
          sections: [
            {
              op: "patch",
              id: "experience",
              entryPatches: [
                {
                  op: "patch",
                  index: 0,
                  startDate: "2024-01",
                  bulletPatches: [{ op: "append", text: "Shipped MCP bridge" }],
                },
              ],
            },
            {
              id: "skills",
              groupPatches: [
                {
                  op: "patch",
                  matchLabel: "Languages",
                  addTags: ["TypeScript"],
                  removeTags: ["CoffeeScript"],
                },
              ],
            },
          ],
        },
        { env, fetchImpl: mockFetch },
      );

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.name, "update_portfolio");
      assert.deepEqual(calls[0]?.args, {
        personal_information: {
          full_name: "Ada Lovelace",
          website: "https://ada.example.com",
          calendly_url: "https://cal.example.com/ada",
        },
        life_story: "Built analytical engines.",
        sections: [
          {
            op: "patch",
            id: "experience",
            entry_patches: [
              {
                op: "patch",
                index: 0,
                start_date: "2024-01",
                bullet_patches: [{ op: "append", text: "Shipped MCP bridge" }],
              },
            ],
          },
          {
            id: "skills",
            group_patches: [
              {
                op: "patch",
                match_label: "Languages",
                add_tags: ["TypeScript"],
                remove_tags: ["CoffeeScript"],
              },
            ],
          },
        ],
      });

      assert.equal(res.personalInformation.fullName, "Ada Lovelace");
      assert.equal("token" in res.personalInformation, false);
      assert.equal(res.lifeStory, "Built analytical engines.");
      assert.equal(res.updatedAt, "2026-12-23T15:50:00Z");

      await assert.rejects(
        () => updatePortfolio({}, { env, fetchImpl: mockFetch }),
        /at least one of personalInformation, lifeStory, or sections/,
      );
      await assert.rejects(
        () => updatePortfolio({ personalInformation: {} }, { env, fetchImpl: mockFetch }),
        /at least one field/,
      );
      await assert.rejects(
        () => updatePortfolio({ sections: [] }, { env, fetchImpl: mockFetch }),
        /at least one section patch/,
      );

      await assert.rejects(
        () =>
          updatePortfolio(
            { lifeStory: "Updated" },
            {
              env,
              fetchImpl: async () =>
                rpcToolResult(
                  { error: `Agent token is missing required scope(s): profiles:write (${TOKEN})` },
                  true,
                ),
            },
          ),
        (err: Error) => {
          assert.match(err.message, /profiles:write/);
          assert.match(err.message, /YARBA Settings -> Agent Tokens/);
          assert.match(err.message, /yarba\.token/);
          assert.equal(err.message.includes(TOKEN), false);
          return true;
        },
      );
    });
  });

  it("regenerates resumes via MCP job polling + %PDF- verification and falls back cleanly to REST /api/v1/resumes/{id}/regenerate (RPT-0114)", async () => {
    await withTempOpsHome(async (home) => {
      const env = { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN };
      const mcpCalls: string[] = [];
      let jobPolls = 0;

      const mcpRes = await regenerateResume(
        {
          resumeId: RESUME_OID,
          fitPages: 1,
          idempotencyKey: "regen-key-01",
        },
        {
          env,
          pollIntervalMs: 1,
          sleep: async () => {},
          fetchImpl: async (_input, init) => {
            const body = JSON.parse(String(init?.body)) as {
              params: { name: string; arguments: Record<string, unknown> };
            };
            mcpCalls.push(body.params.name);
            switch (body.params.name) {
              case "regenerate_resume":
                assert.deepEqual(body.params.arguments, {
                  resume_id: RESUME_OID,
                  generate_pdf: true,
                  include_pdf_base64: false,
                  idempotency_key: "regen-key-01",
                });
                return rpcToolResult({
                  job_id: "job_regen_1",
                  state: "queued",
                  sequence: 1,
                  message: "Queued",
                });
              case "get_resume_job":
                jobPolls += 1;
                return rpcToolResult({
                  job_id: "job_regen_1",
                  state: jobPolls === 1 ? "compiling" : "completed",
                  sequence: jobPolls + 1,
                  message: jobPolls === 1 ? "Compiling PDF" : "Completed",
                  resume_id: RESUME_OID,
                  pdf_url: "https://cdn.yarba.app/regenerated.pdf",
                });
              case "fit_resume_pages":
                return rpcToolResult({
                  resume_id: RESUME_OID,
                  pages: 1,
                  fitted: true,
                });
              case "get_resume_pdf":
                return rpcToolResult({
                  resume_id: RESUME_OID,
                  pdf_url: "https://cdn.yarba.app/regenerated.pdf",
                  filename: "ada-regenerated.pdf",
                  size_bytes: SAMPLE_PDF_BYTES.length,
                  pdf_base64: SAMPLE_PDF_B64,
                });
              default:
                throw new Error(`Unexpected MCP tool ${body.params.name}`);
            }
          },
        },
      );

      assert.deepEqual(mcpCalls, [
        "regenerate_resume",
        "get_resume_job",
        "get_resume_job",
        "fit_resume_pages",
        "get_resume_pdf",
      ]);
      assert.deepEqual(mcpRes, {
        resumeId: RESUME_OID,
        jobId: "job_regen_1",
        status: "completed",
        transport: "mcp",
        pdfReady: true,
        pdfVerified: true,
        pdfBytes: SAMPLE_PDF_BYTES.length,
        pdfUrl: "https://cdn.yarba.app/regenerated.pdf",
        filename: "ada-regenerated.pdf",
        pageFit: {
          resume_id: RESUME_OID,
          pages: 1,
          fitted: true,
        },
      });
      assert.equal("pdf_base64" in mcpRes, false);

      // REST fallback when MCP server reports unknown tool for regenerate_resume
      const restRequests: Array<{ method: string; url: string; idempotency: string | null }> = [];
      const restRes = await regenerateResume(
        {
          resumeId: RESUME_OID,
          verifyPdf: true,
          idempotencyKey: "rest-regen-02",
        },
        {
          env,
          pollIntervalMs: 1,
          sleep: async () => {},
          fetchImpl: async (input, init) => {
            const url = String(input);
            const method = init?.method ?? "GET";
            const headers = new Headers(init?.headers);
            assert.equal(headers.get("authorization"), `Bearer ${TOKEN}`);
            restRequests.push({
              method,
              url,
              idempotency: headers.get("idempotency-key"),
            });
            if (url === "https://api.yarba.app/mcp") {
              return jsonResponse(200, {
                jsonrpc: "2.0",
                id: 1,
                error: { code: -32601, message: "Unknown tool: regenerate_resume" },
              });
            }
            if (
              url ===
              `https://api.yarba.app/api/v1/resumes/${RESUME_OID}/regenerate?generate_pdf=true`
            ) {
              return jsonResponse(202, {
                job_id: "job_rest_1",
                sequence: 1,
                state: "queued",
                message: "Queued",
              });
            }
            if (url === "https://api.yarba.app/api/v1/jobs/job_rest_1") {
              return jsonResponse(200, {
                job_id: "job_rest_1",
                sequence: 2,
                state: "completed",
                message: "Done",
                resume_id: RESUME_OID,
              });
            }
            if (url === `https://api.yarba.app/api/v1/resumes/${RESUME_OID}/pdf`) {
              return jsonResponse(200, {
                pdf_url: "https://cdn.yarba.app/rest.pdf",
              });
            }
            if (url === `https://api.yarba.app/api/v1/resumes/${RESUME_OID}/pdf/download`) {
              return new Response(SAMPLE_PDF_BYTES, {
                status: 200,
                headers: {
                  "content-type": "application/pdf",
                  "content-disposition": 'attachment; filename="rest-resume.pdf"',
                },
              });
            }
            throw new Error(`Unexpected URL ${method} ${url}`);
          },
        },
      );

      assert.equal(restRequests[1]?.idempotency, "rest-regen-02");
      assert.deepEqual(restRes, {
        resumeId: RESUME_OID,
        jobId: "job_rest_1",
        status: "completed",
        transport: "rest",
        pdfReady: true,
        pdfVerified: true,
        pdfBytes: SAMPLE_PDF_BYTES.length,
        pdfUrl: "https://cdn.yarba.app/rest.pdf",
        filename: "rest-resume.pdf",
      });

      // Rejects invalid PDF payload on verification
      await assert.rejects(
        () =>
          regenerateResume(
            { resumeId: RESUME_OID, verifyPdf: true },
            {
              env,
              fetchImpl: async (_input, init) => {
                const body = JSON.parse(String(init?.body)) as { params: { name: string } };
                if (body.params.name === "regenerate_resume") {
                  return rpcToolResult({ resume_id: RESUME_OID, status: "completed" });
                }
                return rpcToolResult({
                  resume_id: RESUME_OID,
                  pdf_base64: Buffer.from("not-a-pdf", "utf8").toString("base64"),
                });
              },
            },
          ),
        /%PDF-/,
      );
    });
  });

  it("reads YARBA_AGENT_TOKEN from ~/.ops/yarba.env with env > yarba.token > yarba.env precedence (RPT-0051)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yarba-env-test-"));
    try {
      const env: NodeJS.ProcessEnv = { OPS_HOME: dir };
      const envFile = yarbaEnvPath(env);
      writeFileSync(
        envFile,
        '# Provisioned via bitwarden_inject_env\nOTHER_KEY="ignored"\nexport YARBA_AGENT_TOKEN="env-file-secret-tok"\n',
        "utf8",
      );
      assert.equal(readTokenFromEnvFile(envFile), "env-file-secret-tok");

      const statusFromEnvFile = await yarbaStatus(env, undefined, { probe: false });
      assert.equal(statusFromEnvFile.ready, true);
      assert.equal(statusFromEnvFile.source, "env_file");

      // yarba.token takes precedence over yarba.env
      writeFileSync(yarbaTokenPath(env), "raw-token-file-tok\n", "utf8");
      const statusFromFile = await yarbaStatus(env, undefined, { probe: false });
      assert.equal(statusFromFile.source, "file");

      // process env takes precedence over both files
      const statusFromEnv = await yarbaStatus(
        { ...env, YARBA_AGENT_TOKEN: "direct-env-tok" },
        undefined,
        { probe: false },
      );
      assert.equal(statusFromEnv.source, "env");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters yarba_portfolio by section / sections and projects compact summaryOnly metadata below 60,000 chars (RPT-0095)", async () => {
    const rawLargePortfolio = {
      personal_information: {
        full_name: "Ada Lovelace",
        email: "ada@example.com",
      },
      life_story: "A".repeat(3_500),
      sections: [
        {
          id: "career_summary",
          type: "summary",
          title: "Career Summary",
          text: "B".repeat(3_500),
        },
        {
          id: "core_skills",
          type: "grouped_tags",
          title: "Technical Skills",
          groups: [
            { label: "Languages", tags: ["TypeScript", "Rust", "Python"] },
            { label: "Platforms", tags: ["Linux", "Kubernetes"] },
          ],
        },
        {
          id: "work_experience",
          type: "timeline",
          title: "Work Experience",
          entries: [
            {
              id: "exp-1",
              title: "Principal Engineer",
              subtitle: "Analytical Labs",
              description: "C".repeat(2_000),
              bullets: ["D".repeat(450), "E".repeat(450)],
            },
            {
              id: "exp-2",
              title: "Staff Engineer",
              subtitle: "Babbage Systems",
              description: "F".repeat(2_000),
              bullets: ["G".repeat(450)],
            },
          ],
        },
        ...Array.from({ length: 30 }, (_, sIdx) => ({
          id: `archive_${sIdx}`,
          type: "timeline",
          title: `Project Archive ${sIdx}`,
          entries: Array.from({ length: 25 }, (__, eIdx) => ({
            id: `proj-${sIdx}-${eIdx}`,
            title: `System Architecture Initiative ${sIdx}.${eIdx}`,
            subtitle: "Distributed Runtime Group",
            description: "X".repeat(1_500),
            bullets: ["Y".repeat(450), "Z".repeat(450)],
          })),
        })),
      ],
    };

    const parsed = parsePortfolio(rawLargePortfolio);
    assert.ok(
      JSON.stringify(parsed, null, 2).length > 60_000,
      "fixture must exceed 60k chars unfiltered",
    );

    // Case-insensitive substring filter on `section`
    const singleFiltered = applyPortfolioQuery(parsed, { section: "WORK EXP" });
    assert.equal(singleFiltered.sections.length, 1);
    assert.equal(singleFiltered.sections[0]?.id, "work_experience");
    assert.ok(render(singleFiltered, 60_000).length < 60_000);
    assert.equal(render(singleFiltered, 60_000).includes("[truncated"), false);

    // Multiple `sections` filters matching id/key and title
    const multiFiltered = applyPortfolioQuery(parsed, {
      sections: ["core_skills", "career summary"],
    });
    assert.deepEqual(
      multiFiltered.sections.map((s) => s.id),
      ["career_summary", "core_skills"],
    );

    // `summaryOnly: true` strips full text, descriptions, bullets, tag arrays, and lifeStory body
    const summaryView = applyPortfolioQuery(parsed, {
      summaryOnly: true,
    }) as PortfolioSummaryContent;
    assert.equal(summaryView.summaryOnly, true);
    assert.equal(summaryView.lifeStory, null);
    assert.equal(summaryView.hasLifeStory, true);
    assert.equal(summaryView.totalSections, 33);
    assert.equal(summaryView.sections[0]?.key, "career_summary");
    assert.equal(summaryView.sections[0]?.itemCount, 0);
    assert.equal("text" in (summaryView.sections[0] ?? {}), false);
    assert.equal(summaryView.sections[1]?.itemCount, 2);
    assert.deepEqual(summaryView.sections[1]?.items, [
      { title: "Languages" },
      { title: "Platforms" },
    ]);
    assert.equal(summaryView.sections[2]?.itemCount, 2);
    assert.deepEqual(summaryView.sections[2]?.items, [
      { id: "exp-1", title: "Principal Engineer" },
      { id: "exp-2", title: "Staff Engineer" },
    ]);
    // Archive sections with 25 entries report itemCount: 25 while capping preview items at 10
    assert.equal(summaryView.sections[3]?.itemCount, 25);
    assert.equal(summaryView.sections[3]?.items.length, 10);
    assert.equal(summaryView.sections[3]?.itemsTruncated, true);

    const renderedSummary = render(summaryView, 60_000);
    assert.ok(renderedSummary.length < 60_000);
    assert.equal(renderedSummary.includes("[truncated"), false);
    assert.equal(renderedSummary.includes("XXXX"), false);
    assert.equal(renderedSummary.includes("YYYY"), false);

    // End-to-end getPortfolio with combined section + summaryOnly
    await withTempOpsHome(async (home) => {
      const env = { OPS_HOME: home, YARBA_AGENT_TOKEN: TOKEN };
      const combined = (await getPortfolio({
        env,
        section: "experience",
        summaryOnly: true,
        fetchImpl: async () => rpcToolResult(rawLargePortfolio),
      })) as PortfolioSummaryContent;
      assert.equal(combined.summaryOnly, true);
      assert.equal(combined.totalSections, 33);
      assert.equal(combined.sections.length, 1);
      assert.equal(combined.sections[0]?.id, "work_experience");
      assert.equal(combined.sections[0]?.itemCount, 2);

      // Unfiltered large portfolio automatically bounds under 55,000 chars of valid JSON with continuation metadata (RPT-0131).
      const page1 = (await getPortfolio({
        env,
        fetchImpl: async () => rpcToolResult(rawLargePortfolio),
      })) as PortfolioContent;
      const renderedPage1 = render(page1, 60_000);
      assert.ok(renderedPage1.length <= MAX_PORTFOLIO_OUTPUT_CHARS);
      assert.equal(renderedPage1.includes("[truncated"), false);
      const parsedPage1 = JSON.parse(renderedPage1) as PortfolioContent;
      assert.equal(parsedPage1.truncated, true);
      assert.equal(parsedPage1.totalSections, 33);
      assert.equal(parsedPage1.totalMatchedSections, 33);
      assert.equal(parsedPage1.offset, 0);
      assert.ok((parsedPage1.includedSections?.length ?? 0) > 0);
      assert.ok((parsedPage1.remainingSections?.length ?? 0) > 0);
      assert.equal(parsedPage1.nextOffset, parsedPage1.includedSections?.length);
      assert.match(parsedPage1.nextCallHint ?? "", /offset:/);

      // Follow-up page using nextOffset packs complete archive section(s) that fit under 55,000 chars without repeating lifeStory.
      const page2 = (await getPortfolio({
        env,
        offset: parsedPage1.nextOffset ?? 1,
        maxSections: 2,
        fetchImpl: async () => rpcToolResult(rawLargePortfolio),
      })) as PortfolioContent;
      assert.equal(page2.lifeStory, null);
      assert.ok(page2.sections.length >= 1 && page2.sections.length <= 2);
      assert.equal(page2.offset, parsedPage1.nextOffset);
      assert.equal(page2.includedSections?.[0], parsedPage1.remainingSections?.[0]);
      assert.ok(render(page2, 60_000).length <= MAX_PORTFOLIO_OUTPUT_CHARS);

      // Explicit maxSections: 2 on smaller sections returns exact 2 sections with nextOffset: 2.
      const firstTwo = (await getPortfolio({
        env,
        offset: 0,
        maxSections: 2,
        fetchImpl: async () => rpcToolResult(rawLargePortfolio),
      })) as PortfolioContent;
      assert.equal(firstTwo.sections.length, 2);
      assert.equal(firstTwo.nextOffset, 2);
    });

    // Single oversized section exceeding maxChars trims entries cleanly and records truncatedSections.
    const singleGiantSection = boundPortfolioContent(
      {
        personalInformation: { fullName: "Ada Lovelace" },
        lifeStory: null,
        truncated: false,
      },
      [
        {
          id: "giant_timeline",
          type: "timeline",
          title: "Giant Timeline",
          entries: Array.from({ length: 35 }, (_, idx) => ({
            id: `item-${idx}`,
            title: `Large Entry ${idx}`,
            description: "Q".repeat(2_000),
          })),
        },
      ],
      1,
      { maxChars: 12_000 },
    );
    const giantSerialized = JSON.stringify(singleGiantSection, null, 2);
    assert.ok(giantSerialized.length <= 12_000);
    assert.ok(JSON.parse(giantSerialized));
    assert.equal(singleGiantSection.truncated, true);
    assert.deepEqual(singleGiantSection.truncatedSections, ["giant_timeline"]);
    assert.equal(singleGiantSection.nextOffset, null);

    // MCP-first resume generation and job reuse guidance is present in provider and SKILL.md (RPT-0136).
    const resumeCreateTool = yarba.tools.find((t) => t.name === "yarba_resume_create");
    assert.match(resumeCreateTool?.description ?? "", /browser UI form/i);
    assert.match(resumeCreateTool?.description ?? "", /yarba_resume_list/);
    const skillMd = readFileSync(
      join(
        import.meta.dirname,
        "..",
        "plugins",
        "ops-yarba",
        "skills",
        "yarba-portfolio",
        "SKILL.md",
      ),
      "utf8",
    );
    assert.match(skillMd, /MCP-first resume verification and job reuse/);
    assert.match(skillMd, /idempotencyKey/);
  });
});
