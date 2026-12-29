import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import { deepMerge, loadConfig } from "../packages/core/config.ts";
import { localIdentity } from "../packages/core/identity.ts";
import {
  displayPath,
  REVIEW_MARKER,
  recordEdit,
  recordPrompt,
  requestReview,
} from "../packages/core/review.ts";
import { referenceHints, removedIdentifiers, staleMentions } from "../packages/core/review-docs.ts";
import { scanEdit } from "../packages/core/review-scan.ts";
import type { CanonicalHookInput, Config } from "../packages/core/types.ts";

let dir: string;
let root: string;
let cfg: Config;

const turn = (extra: Partial<CanonicalHookInput> = {}): CanonicalHookInput => ({
  harness: "canonical",
  event: "stop",
  conversationId: "c1",
  workspaceRoots: [root],
  ...extra,
});

function edit(file: string, newString: string, oldString = ""): void {
  const payload = turn({
    event: "afterFileEdit",
    filePath: join(root, file),
    edits: [{ oldString, newString }],
  });
  recordEdit(payload, "security", cfg);
  recordEdit(payload, "performance", cfg);
}

const stop = (loop = 0) => requestReview(turn({ status: "completed", loopCount: loop }), cfg);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-review-"));
  root = join(dir, "ws");
  mkdirSync(join(root, "src"), { recursive: true });
  process.env.OPS_REVIEW_DIR = join(dir, "state");
  delete process.env.OPS_REVIEW;
  cfg = loadConfig({ reload: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.OPS_REVIEW_DIR;
});

describe("review coordination", () => {
  const CODE =
    "for (const id of ids) {\n  const row = await db.query(`SELECT * FROM t WHERE id = ${id}`);\n  out.push(row);\n}";

  it("requests one combined review covering every installed lens", () => {
    recordPrompt(turn({ event: "beforePrompt", prompt: "load rows" }), "security", cfg);
    recordPrompt(turn({ event: "beforePrompt", prompt: "load rows" }), "performance", cfg);
    edit("src/rows.ts", CODE);
    const message = stop().followupMessage ?? "";
    assert.ok(message.startsWith(REVIEW_MARKER));
    assert.ok(message.indexOf("### Performance") < message.indexOf("### Security"));
    assert.match(message, /security\/sql-injection/);
    assert.match(message, /performance\/query-in-loop/);
    assert.match(message, /ops-performance, ops-security/);
  });

  it("answers every stop hook of the same turn identically", () => {
    edit("src/rows.ts", CODE);
    const first = stop();
    const second = stop();
    assert.ok(first.followupMessage);
    assert.deepEqual(second, first);
  });

  it("does not re-review fixes made during the review round", () => {
    recordPrompt(turn({ event: "beforePrompt", prompt: "load rows" }), "security", cfg);
    edit("src/rows.ts", CODE);
    assert.ok(stop().followupMessage);
    recordPrompt(
      turn({ event: "beforePrompt", prompt: `${REVIEW_MARKER} Automatic review` }),
      "security",
      cfg,
    );
    edit("src/rows.ts", "const rows = await db.query(sql, [ids]);\nreturn rows;\n// batched");
    assert.deepEqual(stop(1), {});
  });

  it("reviews the next user turn again, but only its own changes", () => {
    edit("src/rows.ts", CODE);
    stop();
    recordPrompt(turn({ event: "beforePrompt", prompt: "now add caching" }), "security", cfg);
    edit(
      "src/cache.ts",
      "const cache = new Map();\nexport const get = (k) => cache.get(k);\nexport const set = (k, v) => cache.set(k, v);",
    );
    const message = stop().followupMessage ?? "";
    assert.match(message, /`src\/cache\.ts`/);
    assert.doesNotMatch(message, /rows\.ts/);
  });

  it("honours ignore patterns and the kill switch", () => {
    cfg = deepMerge(cfg, { review: { ignore: ["^src/generated/"] } });
    edit("src/generated/api.ts", CODE);
    assert.deepEqual(stop(), {});

    process.env.OPS_REVIEW = "off";
    edit("src/rows.ts", CODE);
    assert.deepEqual(stop(), {});
  });

  it("skips aborted turns and turns without a conversation", () => {
    edit("src/rows.ts", CODE);
    assert.deepEqual(requestReview(turn({ status: "aborted" }), cfg), {});
    assert.deepEqual(
      requestReview({ harness: "canonical", event: "stop", status: "completed" }, cfg),
      {},
    );
  });

  it("asks for subagents only on large changes", () => {
    for (let i = 0; i < 8; i++) edit(`src/f${i}.ts`, CODE);
    assert.match(
      stop().followupMessage ?? "",
      /security-reviewer.*performance-reviewer|performance-reviewer.*security-reviewer/,
    );
  });

  it("preserves edits across Antigravity mid-turn PreInvocation calls and completes after one review round", () => {
    recordPrompt(
      turn({ harness: "antigravity", event: "beforePrompt", prompt: "fix query", loopCount: 0 }),
      "security",
      cfg,
    );
    edit("src/rows.ts", CODE);
    // Tool step repeats lastUserInput after the edit.
    recordPrompt(
      turn({ harness: "antigravity", event: "beforePrompt", prompt: "fix query", loopCount: 0 }),
      "security",
      cfg,
    );
    const first = requestReview(
      turn({ harness: "antigravity", status: "completed", loopCount: 0 }),
      cfg,
    );
    assert.match(first.followupMessage ?? "", /`src\/rows\.ts`/);

    // Continuation after review block repeats lastUserInput at loopCount 1.
    recordPrompt(
      turn({ harness: "antigravity", event: "beforePrompt", prompt: "fix query", loopCount: 1 }),
      "security",
      cfg,
    );
    assert.deepEqual(
      requestReview(turn({ harness: "antigravity", status: "completed", loopCount: 1 }), cfg),
      {},
    );
  });
});

describe("review scanner", () => {
  it("reports hints with file line numbers when the file is readable", () => {
    const file = join(root, "src", "a.py");
    const added = "def run(cmd):\n    subprocess.run(cmd, shell=True)";
    writeFileSync(file, `import subprocess\n\n${added}\n`);
    const hints = scanEdit(
      "security",
      "src/a.py",
      [{ newString: added }],
      `import subprocess\n\n${added}\n`,
    );
    assert.deepEqual(
      hints.map((h) => [h.rule, h.line]),
      [["security/shell-injection", 4]],
    );
  });

  it("flags secrets, TLS bypass and weak crypto but not ordinary code", () => {
    const rules = (text: string, path = "src/x.ts") =>
      scanEdit("security", path, [{ newString: text }]).map((h) => h.rule);
    assert.deepEqual(rules('const key = "AKIAIOSFODNN7EXAMPLE";'), ["security/hardcoded-secret"]);
    assert.deepEqual(rules("https.request({ rejectUnauthorized: false })"), [
      "security/tls-disabled",
    ]);
    assert.deepEqual(rules('crypto.createHash("md5")'), ["security/weak-crypto"]);
    assert.deepEqual(rules("const total = items.reduce((a, b) => a + b, 0);"), []);
  });

  it("flags floating actions, images and npm ranges, and accepts pins", () => {
    const rules = (text: string, path: string) =>
      scanEdit("security", path, [{ newString: text }]).map((h) => h.rule);
    const wf = ".github/workflows/ci.yml";
    const pinned = "3d3c42e5aac5ba805825da76410c181273ba90b1";
    const digest = "116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5";
    assert.deepEqual(rules("      - uses: actions/checkout@v7", wf), ["security/floating-action"]);
    assert.deepEqual(rules(`      - uses: actions/checkout@${pinned} # v7.0.1`, wf), []);
    assert.deepEqual(rules("    runs-on: ubuntu-latest", wf), []);
    assert.deepEqual(rules("    uses: ./.github/workflows/image.yml", wf), []);
    assert.deepEqual(rules("FROM node:24-alpine", "Dockerfile"), ["security/floating-image"]);
    assert.deepEqual(rules(`FROM node:24-alpine@sha256:${digest}`, "Dockerfile"), []);
    assert.deepEqual(rules("FROM scratch", "Dockerfile"), []);
    assert.deepEqual(rules("FROM base AS deps", "Dockerfile"), []);
    assert.deepEqual(
      rules(`FROM node:{{ node_version }}-alpine@sha256:${digest} AS base`, "Dockerfile.jinja"),
      [],
    );
    assert.deepEqual(rules('    "@types/node": "^24.19.2",', "package.json"), [
      "security/floating-range",
    ]);
    assert.deepEqual(rules('    "@types/node": "24.19.2",', "package.json"), []);
    assert.deepEqual(rules('    "node": ">=24"', "package.json"), []);
  });

  it("flags performance smells but leaves concurrent code alone", () => {
    const rules = (text: string) =>
      scanEdit("performance", "src/x.ts", [{ newString: text }]).map((h) => h.rule);
    assert.deepEqual(rules("users.map((u) => orders.find((o) => o.user === u.id))"), [
      "performance/nested-scan",
    ]);
    assert.deepEqual(rules("for (const u of users) {\n  await notify(u);\n}"), [
      "performance/await-in-loop",
    ]);
    assert.deepEqual(rules("await Promise.all(users.map((u) => notify(u)));"), []);
  });

  it("asks reviewers to justify extra CI runtimes", () => {
    const workflow = ".github/workflows/ci.yml";
    const rules = (text: string, file = workflow) =>
      scanEdit("standards", file, [{ newString: text }]).map((hint) => hint.rule);
    assert.deepEqual(rules('    python: ["3.13", "3.14"]'), ["standards/runtime-matrix"]);
    assert.deepEqual(rules("node-version: [22, 24]"), ["standards/runtime-matrix"]);
    assert.deepEqual(rules('python: ["3.14"]'), []);
    assert.deepEqual(rules('python: ["3.14", ]'), []);
    assert.deepEqual(rules('python: ["3.13", "3.14"]', "config.yml"), []);
    assert.deepEqual(rules("os: [ubuntu, windows]"), []);
  });

  it("flags history narration, dead code and shims but not present-tense code", () => {
    const rules = (text: string, path = "src/x.ts") =>
      scanEdit("standards", path, [{ newString: text }]).map((h) => h.rule);
    assert.deepEqual(rules("// The parser no longer accepts YAML."), ["standards/history-comment"]);
    assert.deepEqual(rules("# previously returned None\nreturn []", "src/x.py"), [
      "standards/history-comment",
    ]);
    assert.deepEqual(rules("// const old = load(path);"), ["standards/commented-out-code"]);
    assert.deepEqual(rules("export const fetchUserV1 = fetchUser;"), ["standards/compat-shim"]);
    assert.deepEqual(rules("// @ts-ignore\nrun();"), ["standards/suppression"]);
    assert.deepEqual(rules("The `serve` command was renamed from `start`.", "docs/cli.md"), [
      "standards/history-doc",
    ]);
    assert.deepEqual(rules("// Parses JSON config; YAML is not supported.\nparse(text);"), []);
    assert.deepEqual(rules("Run `pnpm serve` to start the server.", "docs/cli.md"), []);
  });

  it("flags unfinished-work markers but not the TODO.md plan file", () => {
    const rules = (text: string, path = "src/x.ts") =>
      scanEdit("standards", path, [{ newString: text }]).map((h) => h.rule);
    assert.deepEqual(rules("// TODO handle retries"), ["standards/todo"]);
    assert.deepEqual(rules("Track it as a TODO."), ["standards/todo"]);
    assert.deepEqual(rules("Read the task in `TODO.md` first.", "docs/x.md"), []);
  });

  it("flags personal and machine-specific paths but not placeholders", () => {
    const rules = (text: string, path = "docs/setup.md") =>
      scanEdit("standards", path, [{ newString: text }]).map((h) => h.rule);
    for (const text of [
      "Clone into C:\\Users\\alice\\code.",
      "Clone into c:\\users\\bob\\code.",
      "Open C:\\Users\\me.alice\\code.",
      "Projects live in D:\\Work\\app.",
      "Projects live in d:\\work\\app.",
      'const dir = "/home/alice/app";',
      "See file:///Users/alice/notes.",
      "Mounted at /mnt/c/Users/alice/code.",
    ]) {
      assert.deepEqual(rules(text), ["standards/personal-path"], text);
    }
    for (const text of [
      "Use `C:/Users/<you>/.ops/gh-read` or `~/code/app`.",
      "Shared files are in C:\\Users\\Public\\x and /Users/Shared/x.",
      "Expand C:\\Users\\%USERNAME%\\x or /home/$USER/app.",
      "Set %USERPROFILE% or $HOME; see https://example.com/home/docs.",
      "Create C:\\code\\app for the example.",
    ]) {
      assert.deepEqual(rules(text), [], text);
    }
  });

  it("flags personal email addresses but not placeholders, company domains, or attribution", () => {
    const rules = (text: string, path = "docs/setup.md") =>
      scanEdit("standards", path, [{ newString: text }]).map((h) => h.rule);
    assert.deepEqual(rules("Contact ada.lovelace@gmail.com for access."), [
      "standards/personal-email",
    ]);
    for (const text of [
      "Contact ada@example.com.",
      "Contact ops@acme.com.",
      "Use you@gmail.com as the sample login.",
      '"author": "x@gmail.com"',
    ]) {
      assert.deepEqual(rules(text), [], text);
    }
  });

  it("flags the local git identity only when an identity is supplied", () => {
    const identity = { names: ["Ada Lovelace"], emails: ["ada@example.org"] };
    const rules = (text: string, id: typeof identity | null = identity) =>
      scanEdit("standards", "docs/guide.md", [{ newString: text }], undefined, id ?? undefined).map(
        (h) => h.rule,
      );
    for (const text of [
      "Written by Ada Lovelace.",
      "ADA LOVELACE signs off.",
      "Mail ada@example.org.",
    ]) {
      assert.deepEqual(rules(text), ["standards/personal-identity"], text);
    }
    assert.deepEqual(rules("Adalovelace is a handle."), []);
    assert.deepEqual(rules("Copyright Ada Lovelace"), []);
    assert.deepEqual(rules("Written by Ada Lovelace.", null), []);
    assert.ok(
      !scanEdit("standards", "docs/guide.md", [{ newString: "Ada Lovelace" }], undefined, identity)
        .map((h) => h.message)
        .join(" ")
        .includes("Ada"),
    );
  });

  it("reads the local identity through an injected git config reader", () => {
    const values: Record<string, string> = {
      "user.name": "Ada Lovelace",
      "user.email": "ada@example.org",
    };
    assert.deepEqual(
      localIdentity((key) => values[key] ?? ""),
      { names: ["Ada Lovelace"], emails: ["ada@example.org"] },
    );
    assert.deepEqual(
      localIdentity(() => ""),
      { names: [], emails: [] },
    );
  });

  it("finds docs that mention identifiers an edit removed", () => {
    writeFileSync(join(root, "README.md"), "# App\n\nCall `loadOrderTotals()` first.\n");
    mkdirSync(join(root, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(root, "node_modules", "dep", "README.md"), "loadOrderTotals");
    writeFileSync(join(root, "CHANGELOG.md"), "- added loadOrderTotals");
    const removed = removedIdentifiers(
      [
        {
          oldString: "export function loadOrderTotals() {",
          newString: "export function orderTotals() {",
        },
      ],
      "export function orderTotals() {}\n",
    );
    assert.deepEqual(removed, ["loadOrderTotals"]);
    assert.deepEqual(
      staleMentions(root, removed).map((h) => h.message),
      [
        "`README.md:3` mentions `loadOrderTotals`, which this edit removed; update or delete that text if nothing defines it",
      ],
    );
  });

  it("checks links and repository paths in added doc lines", () => {
    writeFileSync(join(root, "src", "a.ts"), "");
    const doc = join(root, "docs", "guide.md");
    const hints = referenceHints(
      doc,
      root,
      [
        "See [a](../src/a.ts), [gone](../src/gone.ts), [web](https://x.dev) and [top](#top).",
        "Paths: `src/a.ts`, `src/b.ts`, `hooks/hooks.json`, `~/.ops/config.json`, `plugins/*/x`.",
      ],
      10,
    );
    assert.deepEqual(
      hints.map((h) => [h.rule, h.line, h.message]),
      [
        ["docs/broken-link", 10, "link target `../src/gone.ts` does not exist"],
        ["docs/missing-path", 11, "`src/b.ts` does not exist"],
      ],
    );
  });

  it("shows workspace-relative paths with forward slashes", () => {
    assert.equal(displayPath(join(root, "src", "a.ts"), [root]), "src/a.ts");
    assert.equal(
      displayPath(join(dir, "other.ts"), [root]),
      join(dir, "other.ts").replaceAll("\\", "/"),
    );
  });
});
