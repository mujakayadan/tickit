import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import type { ToolContext } from "../packages/core/types.ts";
import {
  liveClient,
  parseRetryAfter,
  type ResearchClient,
  resetResearchClientState,
  SourceError,
} from "../plugins/ops-research/client.ts";
import provider, { appendBib } from "../plugins/ops-research/provider.ts";
import {
  abstractFromIndex,
  arxivId,
  citeKey,
  dedupe,
  escapeBib,
  mergeBib,
  parseId,
  toBibtex,
  type Work,
  worksFromArxiv,
} from "../plugins/ops-research/records.ts";
import { getWork, relatedWorks, searchWorks } from "../plugins/ops-research/search.ts";
import { REPO_ROOT } from "../scripts/lib.ts";

const attention: Work = {
  title: "Attention Is All You Need",
  authors: ["Ashish Vaswani", "Noam Shazeer"],
  year: 2017,
  venue: "NeurIPS",
  doi: "10.5555/3295222.3295349",
  openAlex: "W2626778328",
  url: "https://doi.org/10.5555/3295222.3295349",
  abstract: "Hello world",
  citations: 9,
};

const ARXIV = `<?xml version="1.0"?>
<feed>
  <entry>
    <id>https://arxiv.org/abs/1706.03762v7</id>
    <title>Attention Is All You Need</title>
    <published>2017-06-12T00:00:00Z</published>
    <summary>The dominant sequence &amp; transduction models.</summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <doi>10.5555/3295222.3295349</doi>
    <link title="pdf" href="https://arxiv.org/pdf/1706.03762"/>
  </entry>
  <entry>
    <id>https://arxiv.org/abs/1409.0473v1</id>
    <title>Neural Machine Translation</title>
    <published>2014-09-01T00:00:00Z</published>
    <summary>Jointly learning to align and translate.</summary>
    <author><name>Dzmitry Bahdanau</name></author>
  </entry>
</feed>`;

function context(roots: string[]): ToolContext {
  return {
    tier: "write",
    cfg: {} as ToolContext["cfg"],
    provider: {
      allowPrivileged: false,
      credentials: { read: { env: {}, args: [] }, write: { env: {}, args: [] } },
      scope: { allowedRoots: roots },
    },
    cli: (async () => "") as unknown as ToolContext["cli"],
  };
}

function fakeClient(
  json: (url: string) => unknown,
  text: (url: string) => string | undefined = () => undefined,
): ResearchClient {
  return {
    async json<T>(url: string): Promise<T | undefined> {
      return json(url) as T | undefined;
    },
    async text(url: string): Promise<string | undefined> {
      return text(url);
    },
  };
}

const save = provider.tools.find((tool) => tool.name === "research_save");
if (!save?.scope || !save.run) throw new Error("research_save missing");

describe("identifiers and dedupe", () => {
  it("parses DOI, arXiv, OpenAlex and Semantic Scholar ids", () => {
    assert.deepEqual(parseId("https://doi.org/10.5555/3295222.3295349"), {
      kind: "doi",
      value: "10.5555/3295222.3295349",
    });
    assert.deepEqual(parseId("https://arxiv.org/pdf/1706.03762v7.pdf"), {
      kind: "arxiv",
      value: "1706.03762",
    });
    assert.deepEqual(parseId("cs/0001001"), { kind: "arxiv", value: "cs/0001001" });
    assert.deepEqual(parseId("https://openalex.org/W2626778328"), {
      kind: "openalex",
      value: "W2626778328",
    });
    assert.equal(parseId("a".repeat(40))?.kind, "s2");
    assert.equal(parseId("Attention Is All You Need"), undefined);
  });

  it("keeps the first record when a later one shares a DOI or a title", () => {
    const later: Work = { ...attention, title: "A different title", abstract: "dropped" };
    const sameTitle: Work = { title: attention.title, authors: ["Someone Else"], year: 1999 };
    const kept = dedupe([attention, later, sameTitle]);
    assert.deepEqual(kept, [attention]);
  });
});

describe("records from each index", () => {
  it("rebuilds an inverted abstract and drops a non-https PDF", async () => {
    assert.equal(abstractFromIndex({ world: [1], Hello: [0] }), "Hello world");
    const client = fakeClient((url) => {
      assert.match(url, /api\.openalex\.org\/works\?/);
      assert.match(url, /publication_year%3A%3E2016/);
      return {
        results: [
          {
            id: "https://openalex.org/W2626778328",
            display_name: attention.title,
            publication_year: 2017,
            doi: "https://doi.org/10.5555/3295222.3295349",
            authorships: [{ author: { display_name: "Ashish Vaswani" } }],
            primary_location: { source: { display_name: "NeurIPS" } },
            open_access: { oa_url: "http://example.test/paper.pdf" },
            abstract_inverted_index: { Hello: [0], world: [1] },
            cited_by_count: 9,
          },
        ],
      };
    });
    const found = await searchWorks("attention", ["openalex"], 8, 2017, client);
    assert.equal(found.works[0]?.pdf, undefined);
    assert.equal(found.works[0]?.doi, attention.doi);
    assert.equal(found.works[0]?.abstract, "Hello world");
    assert.equal(found.warnings.length, 0);
  });

  it("parses arXiv Atom and applies the year on this side", async () => {
    const parsed = worksFromArxiv(ARXIV);
    assert.equal(parsed[0]?.arxiv, "1706.03762");
    assert.equal(parsed[0]?.pdf, "https://arxiv.org/pdf/1706.03762");
    assert.match(parsed[0]?.abstract ?? "", /sequence & transduction/);
    const client = fakeClient(
      () => undefined,
      (url) => {
        assert.match(url, /search_query=all%3A%22attention%22/);
        return ARXIV;
      },
    );
    const found = await searchWorks("attention", ["arxiv"], 8, 2016, client);
    assert.deepEqual(
      found.works.map((work) => work.arxiv),
      ["1706.03762"],
    );
  });

  it("reports a source failure and still returns the others", async () => {
    const client = fakeClient(
      (url) => {
        if (url.includes("semanticscholar")) {
          throw new SourceError("api.semanticscholar.org rate-limited.", {
            status: 429,
            rateLimited: true,
            retryAfterSeconds: 45,
          });
        }
        return { results: [] };
      },
      () => ARXIV,
    );
    const found = await searchWorks(
      "attention",
      ["openalex", "arxiv", "semanticscholar"],
      8,
      undefined,
      client,
    );
    assert.equal(found.works.length, 2);
    assert.match(found.warnings.join(" "), /semanticscholar.*retryAfterSeconds: 45/);
    assert.deepEqual(found.sourceStatus, {
      openAlex: { ok: true },
      arxiv: { ok: true },
      semanticScholar: {
        ok: false,
        rateLimited: true,
        retryAfterSeconds: 45,
        authenticated: Boolean(process.env.SEMANTIC_SCHOLAR_API_KEY?.trim()),
        error: "api.semanticscholar.org rate-limited. (retryAfterSeconds: 45)",
      },
    });
  });

  it("captures Retry-After on HTTP 429 and includes retryAfterSeconds when sole source fails", async () => {
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    assert.equal(parseRetryAfter("30", now), 30);
    assert.equal(parseRetryAfter("0", now), 0);
    assert.equal(parseRetryAfter("Mon, 01 Jun 2026 12:01:15 GMT", now), 75);
    assert.equal(parseRetryAfter("not-a-date", now), undefined);
    assert.equal(parseRetryAfter(null, now), undefined);

    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "60" },
      })) as unknown as typeof fetch;
    try {
      await assert.rejects(
        async () => searchWorks("attention", ["semanticscholar"], 5, undefined, liveClient()),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /retryAfterSeconds:\s*60|"retryAfterSeconds":60/);
          assert.match(err.message, /"rateLimited":true/);
          return true;
        },
      );
    } finally {
      globalThis.fetch = prevFetch;
      resetResearchClientState();
    }
  });

  it("caches repeated responses, retries transient unauthenticated 429 once, and short-circuits during cooldown", async () => {
    const prevFetch = globalThis.fetch;
    const prevKey = process.env.SEMANTIC_SCHOLAR_API_KEY;
    delete process.env.SEMANTIC_SCHOLAR_API_KEY;
    let clockMs = 10_000;
    const sleeps: number[] = [];
    const client = liveClient({
      now: () => clockMs,
      sleep: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      },
      minUnauthScholarIntervalMs: 1_100,
      defaultCooldownSeconds: 300,
    });

    let s2Calls = 0;
    let openAlexCalls = 0;
    try {
      // 1. Transient 429 with explicit short Retry-After (<= 3s) recovers on single retry, then serves cached response.
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("semanticscholar")) {
          s2Calls += 1;
          if (s2Calls === 1) {
            return new Response("Too Many Requests", {
              status: 429,
              headers: { "Retry-After": "2" },
            });
          }
          return new Response(
            JSON.stringify({
              data: [
                {
                  title: "Attention Is All You Need",
                  year: 2017,
                  authors: [{ name: "Ashish Vaswani" }],
                  externalIds: { DOI: "10.5555/3295222.3295349" },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        openAlexCalls += 1;
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
      resetResearchClientState();

      const first = await searchWorks("attention", ["semanticscholar"], 5, undefined, client);
      assert.equal(first.works.length, 1);
      assert.equal(s2Calls, 2);
      assert.deepEqual(first.sourceStatus.semanticScholar, { ok: true, authenticated: false });
      assert.ok(sleeps.includes(2_000));

      // Repeat identical query -> served from shared TTL cache with zero extra fetch calls.
      const cached = await searchWorks("attention", ["semanticscholar"], 5, undefined, client);
      assert.equal(cached.works.length, 1);
      assert.equal(s2Calls, 2);

      // 2. Headerless 429 enters 300s host cooldown immediately (0 wasted retries); next 3-index search skips S2.
      s2Calls = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("semanticscholar")) {
          s2Calls += 1;
          return new Response("Too Many Requests", { status: 429 });
        }
        if (url.includes("arxiv.org")) {
          return new Response(ARXIV, {
            status: 200,
            headers: { "content-type": "application/atom+xml" },
          });
        }
        openAlexCalls += 1;
        return new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
      resetResearchClientState();

      const limited = await searchWorks(
        "chess weights",
        ["openalex", "arxiv", "semanticscholar"],
        5,
        undefined,
        client,
      );
      assert.equal(s2Calls, 1); // immediate 300s cooldown on headerless 429 without wasted retry sleep
      assert.equal(limited.works.length, 2);
      assert.equal(limited.sourceStatus.semanticScholar?.rateLimited, true);
      assert.equal(limited.sourceStatus.semanticScholar?.cooldown, undefined);
      assert.equal(limited.sourceStatus.semanticScholar?.retryAfterSeconds, 300);
      assert.equal(limited.sourceStatus.semanticScholar?.authenticated, false);

      clockMs += 25_000;
      const duringCooldown = await searchWorks(
        "neural evaluation",
        ["openalex", "arxiv", "semanticscholar"],
        5,
        undefined,
        client,
      );
      assert.equal(s2Calls, 1); // zero additional S2 network hits during active 5m cooldown
      assert.equal(openAlexCalls, 2); // OpenAlex still queried on both three-index searches
      assert.equal(duringCooldown.works.length, 2);
      assert.deepEqual(duringCooldown.sourceStatus.semanticScholar, {
        ok: false,
        rateLimited: true,
        cooldown: true,
        retryAfterSeconds: 275,
        authenticated: false,
        error:
          "api.semanticscholar.org rate-limit cooldown active (retryAfterSeconds: 275). Set SEMANTIC_SCHOLAR_API_KEY for a higher quota.",
      });
    } finally {
      if (prevKey === undefined) delete process.env.SEMANTIC_SCHOLAR_API_KEY;
      else process.env.SEMANTIC_SCHOLAR_API_KEY = prevKey;
      globalThis.fetch = prevFetch;
      resetResearchClientState();
    }
  });

  it("resolves a DOI from the first index that has it", async () => {
    const client = fakeClient(
      (url) => {
        assert.match(url, /openalex\.org\/works\/doi:10\.5555/);
        return {
          id: "https://openalex.org/W2626778328",
          display_name: attention.title,
          publication_year: 2017,
          doi: "https://doi.org/10.5555/3295222.3295349",
          authorships: [],
        };
      },
      () => {
        throw new Error("arXiv should not be called for a DOI");
      },
    );
    const work = await getWork("10.5555/3295222.3295349", client);
    assert.equal(work.openAlex, "W2626778328");
  });

  it("follows OpenAlex reference and citation filters", async () => {
    const urls: string[] = [];
    const client = fakeClient((url) => {
      urls.push(url);
      if (url.includes("/works/doi:")) {
        return {
          id: "https://openalex.org/W1000000001",
          display_name: "Seed",
          doi: "https://doi.org/10.1000/seed",
          authorships: [],
        };
      }
      return {
        results: [
          {
            id: "https://openalex.org/W1000000002",
            display_name: url.includes("cited_by%3A") ? "A reference" : "A citation",
            authorships: [],
          },
        ],
      };
    });
    const related = await relatedWorks("10.1000/seed", 5, "both", client);
    assert.equal(related.references[0]?.title, "A reference");
    assert.equal(related.citations[0]?.title, "A citation");
    assert.ok(urls.some((url) => url.includes("filter=cited_by%3AW1000000001")));
    assert.ok(urls.some((url) => url.includes("filter=cites%3AW1000000001")));
  });
});

describe("BibTeX", () => {
  it("escapes specials and builds a stable key", () => {
    const work: Work = {
      title: "On the loss_of a 100% match",
      authors: ["Ada Lovelace"],
      year: 1843,
      arxiv: "1843.00001",
    };
    assert.equal(escapeBib("100% of a_b & c"), "100\\% of a\\_b \\& c");
    assert.equal(citeKey(work), "lovelace1843loss");
    const bib = toBibtex(work, citeKey(work));
    assert.match(bib, /^@misc\{lovelace1843loss,/);
    assert.match(bib, /archiveprefix = \{arXiv\}/);
    assert.match(bib, /title = \{On the loss\\_of a 100\\% match\}/);
  });

  it("keeps a hostile DOI, arXiv id or URL inside its BibTeX field", () => {
    const work: Work = {
      title: "Safe title",
      authors: ["Ada Lovelace"],
      year: 2024,
      doi: "10.1000/abc}, note={x",
      arxiv: "2401.00001",
      url: "https://example.com/a#frag}, note={y",
    };
    const bib = toBibtex(work, "lovelace2024safe");
    assert.equal(bib.match(/^@/gm)?.length, 1);
    assert.match(bib, /doi = \{10\.1000\/abc, note=x\},/);
    assert.match(bib, /url = \{https:\/\/example.com\/a\\#frag, note=y\},/);
    assert.equal(arxivId("2401.00001}, note={x"), undefined);
    assert.equal(arxivId("2401.00001v3"), "2401.00001");
  });

  it("skips a DOI or cite key already in the file and appends the rest", () => {
    const existing = toBibtex(attention, citeKey(attention));
    const preprint: Work = {
      title: "A fresh preprint on routing",
      authors: ["Grace Hopper"],
      year: 2024,
      arxiv: "2401.00001",
    };
    const merged = mergeBib(existing, [attention, preprint]);
    assert.equal(merged.added.length, 1);
    assert.equal(merged.skipped[0]?.reason.includes(attention.doi ?? ""), true);
    assert.match(merged.text, /@misc\{hopper2024fresh,/);
    assert.equal(merged.text.match(/vaswani2017attention/g)?.length, 1);
  });

  it("appends to a .bib file without dropping what was already there", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-research-"));
    const file = join(dir, "refs.bib");
    writeFileSync(file, toBibtex(attention, citeKey(attention)));
    const preprint: Work = {
      title: "A fresh preprint on routing",
      authors: ["Grace Hopper"],
      year: 2024,
      arxiv: "2401.00001",
    };
    const written = appendBib(file, [attention, preprint]);
    assert.equal(written.added.length, 1);
    const text = readFileSync(file, "utf8");
    assert.match(text, /vaswani2017attention/);
    assert.match(text, /hopper2024fresh/);
  });

  it("refuses a bibliography over 1 MB", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-research-"));
    const file = join(dir, "refs.bib");
    writeFileSync(file, "x".repeat(1_000_001));
    const preprint: Work = {
      title: "A fresh preprint on routing",
      authors: ["Grace Hopper"],
      year: 2024,
      arxiv: "2401.00001",
    };
    assert.throws(() => appendBib(file, [preprint]), /over 1 MB/);
    assert.equal(readFileSync(file, "utf8").length, 1_000_001);
  });
});

describe("research_save paths", () => {
  const args = { file: "", ids: ["10.5555/3295222.3295349"] };

  it("refuses a relative path", () => {
    const reason = save.scope?.({ ...args, file: "refs.bib" }, context([]).provider, context([]));
    assert.match(String(reason), /absolute|invalid format|outside/);
  });

  it("refuses a path outside the allowed roots", () => {
    const root = join(tmpdir(), "ops-research-root");
    const outside = join(tmpdir(), "ops-research-other", "refs.bib");
    const reason = save.scope?.(
      { ...args, file: outside },
      context([root]).provider,
      context([root]),
    );
    assert.match(String(reason), /allowedRoots/);
  });

  it("refuses to create a missing parent directory", async () => {
    const missing = join(tmpdir(), "ops-research-missing-parent", "refs.bib");
    await assert.rejects(async () => {
      await save.run({ ...args, file: missing }, context([]));
    }, /does not exist/);
  });
});

describe("research skills standards", () => {
  it("routes code-backed paper drafts to tracked paper/ files via ops-latex", () => {
    const workflow = readFileSync(
      join(REPO_ROOT, "plugins", "ops-research", "skills", "research-workflow", "SKILL.md"),
      "utf8",
    );
    assert.match(workflow, /paper\/main\.tex/);
    assert.match(workflow, /paper\/refs\.bib/);
    assert.match(workflow, /paper\/figures\//);
    assert.match(workflow, /paper\/main\.pdf/);
    assert.match(workflow, /\\begin\{abstract\}/);
    assert.match(workflow, /latex_preview/);
    assert.match(workflow, /sourceStatus/);
  });

  it("codifies claim-status taxonomy, Lean 4 verification, experiment arms, and Theorem hygiene", () => {
    const publisher = readFileSync(
      join(REPO_ROOT, "plugins", "ops-research", "skills", "research-paper-publisher", "SKILL.md"),
      "utf8",
    );
    for (const status of ["formal", "derived", "assumption", "observational", "conjecture"]) {
      assert.match(publisher, new RegExp(`\`${status}\``));
    }
    assert.match(publisher, /lean-toolchain/);
    assert.match(publisher, /sorry/);
    assert.match(publisher, /axiom/);
    assert.match(publisher, /leanprover\/lean-action@[0-9a-f]{40}/);
    assert.match(publisher, /Experiment Arms Documentation Standard/);
    assert.match(publisher, /Reserve `Theorem`, `Lemma`, `Proposition`/);
  });
});
