import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import { evaluateShell } from "../packages/core/policy.ts";
import type { CanonicalHookInput } from "../packages/core/types.ts";
import scaffold, {
  buildAnswers,
  CATALOG,
  type CreateArgs,
  parseAnswers,
} from "../plugins/ops-scaffold/provider.ts";
import { REPO_ROOT } from "../scripts/lib.ts";

const copierYml = readFileSync(join(REPO_ROOT, "copier.yml"), "utf8");

/** Values of a top-level Copier question's `choices` (both list and mapping forms). */
function copierChoices(question: string): string[] {
  const block = copierYml.split(/\n(?=[A-Za-z_]+:)/).find((b) => b.startsWith(`${question}:`));
  assert.ok(block, `copier.yml has no ${question} question`);
  const inline = block.match(/choices:\s*\[([^\]]*)\]/);
  if (inline) return (inline[1] ?? "").split(",").map((s) => s.trim().replace(/^"|"$/g, ""));
  const lines = (block.split("choices:")[1] ?? "").split("\n").slice(1);
  const values: string[] = [];
  for (const line of lines) {
    const m = line.match(/^ {4}.+:\s*(\S+)\s*$/);
    if (!m) break;
    values.push(m[1] ?? "");
  }
  return values;
}

/** Default of a computed (never asked) Copier question. */
function copierDefault(question: string): string | undefined {
  const block = copierYml.split(/\n(?=[A-Za-z_]+:)/).find((b) => b.startsWith(`${question}:`));
  assert.ok(block, `copier.yml has no ${question} question`);
  assert.match(block, /\n {2}when: false\n/, `${question} must be computed, not asked`);
  return block.match(/\n {2}default: "?([^"\n]*)"?/)?.[1];
}

describe("scaffold catalog", () => {
  it("languages match copier.yml", () => {
    assert.deepEqual(copierChoices("language").sort(), Object.keys(CATALOG).sort());
  });
  for (const [language, entry] of Object.entries(CATALOG)) {
    it(`${language} profiles match copier.yml`, () => {
      assert.deepEqual(
        copierChoices(`${language}_profile`).sort(),
        Object.keys(entry.profiles).sort(),
      );
    });
    for (const [key, version] of Object.entries(entry.runtime)) {
      it(`${language} ${key} is pinned to the copier.yml value`, () => {
        assert.equal(copierDefault(key), version);
      });
    }
  }
});

describe("scaffold buildAnswers", () => {
  const base: CreateArgs = {
    destination: "/tmp/x",
    language: "python",
    profile: "backend",
    project_name: "Billing API",
    license: "MIT",
    author_name: "Acme Inc.",
    agents: ["cursor"],
    mcp_servers: [],
    github_ci: true,
    git_lfs: false,
    initialize_git: false,
    install_deps: false,
  };

  it("maps the profile to the language-specific question and drops unset values", () => {
    const data = buildAnswers({ ...base, package_name: "billing" });
    assert.equal(data.python_profile, "backend");
    assert.equal(data.package_name, "billing");
    assert.equal("destination" in data, false);
    assert.equal("docker" in data, false);
    assert.equal(data.git_lfs, false);
  });
  it("rejects a profile from another language", () => {
    assert.throws(
      () => buildAnswers({ ...base, language: "typescript", profile: "backend" }),
      /not available for typescript/,
    );
  });
  it("supports both typescript/next and typescript/library profiles", () => {
    const lib = buildAnswers({ ...base, language: "typescript", profile: "library" });
    assert.equal(lib.language, "typescript");
    assert.equal(lib.typescript_profile, "library");
    const next = buildAnswers({ ...base, language: "typescript", profile: "next" });
    assert.equal(next.typescript_profile, "next");
  });
  it("rejects options for another language", () => {
    assert.throws(() => buildAnswers({ ...base, group_id: "com.acme" }), /only applies to java/);
  });
  it("requires a copyright holder unless the project has no license", () => {
    const { author_name: _, ...anonymous } = base;
    assert.throws(() => buildAnswers(anonymous), /author_name is required for the MIT license/);
    assert.equal(buildAnswers({ ...anonymous, license: "none" }).license, "none");
  });
});

describe("scaffold parseAnswers", () => {
  it("parses copier's flat YAML", () => {
    const parsed = parseAnswers(
      "# Changes here will be overwritten by Copier\n_commit: v1.2.0\n_src_path: https://github.com/acme/t.git\nagents:\n- cursor\n- claude\nmcp_servers: []\nproject_name: Billing API\ndescription: 'It''s billing.'\ngithub_ci: true\n",
    );
    assert.deepEqual(parsed, {
      _commit: "v1.2.0",
      _src_path: "https://github.com/acme/t.git",
      agents: ["cursor", "claude"],
      mcp_servers: [],
      project_name: "Billing API",
      description: "It's billing.",
      github_ci: true,
    });
  });
});

describe("scaffold project-aware shell rules", () => {
  const fixture = (name: string) => join(REPO_ROOT, "evals", "fixtures", "projects", name);
  const decide = (command: string, payload: Partial<CanonicalHookInput>) =>
    evaluateShell(command, scaffold.shellRules ?? [], {
      harness: "canonical",
      event: "beforeShell",
      ...payload,
    }).permission;

  it("applies rules only inside matching projects", () => {
    assert.equal(decide("pip install x", { cwd: fixture("uv-app") }), "deny");
    assert.equal(decide("pip install x", { cwd: fixture("pnpm-app") }), "allow");
    assert.equal(decide("pip install x", {}), "allow");
  });
  it("finds markers in parent directories", () => {
    assert.equal(decide("pip install x", { cwd: join(fixture("uv-app"), "src") }), "deny");
  });
  it("leaves rules without `when` unconditional", () => {
    assert.equal(decide("copier recopy --trust", {}), "ask");
  });
});
