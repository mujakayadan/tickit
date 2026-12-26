import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import { callTool, makeContext } from "../packages/core/mcp-server.ts";
import { parseAccount, parseModelList, parsePlan } from "../plugins/ops-models/account.ts";
import { ToolError } from "../plugins/ops-models/lib/core/schema-helpers.ts";
import modelsProvider, {
  assertValidModelIdentifier,
  nonCursorCaller,
} from "../plugins/ops-models/provider.ts";
import { type AccountView, route } from "../plugins/ops-models/route.ts";

const SUBAGENTS = [
  "grok-4.7-high-fast",
  "cursor-grok-4.6-high-fast",
  "claude-opus-5-5-medium",
  "gpt-5.6-sol-high",
];

const account = (over: Partial<AccountView> = {}): AccountView => ({
  plan: "plus",
  includedRemaining: 80,
  thirdParty: false,
  models: ["composer-2.5", "grok-4.7"],
  cli: "agent",
  ...over,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("cursor account parsing", () => {
  it("reads the plan and remaining pool and drops secrets", () => {
    const view = parseAccount(
      JSON.stringify({
        account: { membershipType: "premium", accessToken: "sekret-value" },
        usage: { totalPercentUsed: 22 },
      }),
      "composer-2.5\ngrok-4.7\nclaude-opus-5-5\n",
      true,
    );
    assert.equal(view.plan, "premium");
    assert.equal(view.includedRemaining, 78);
    assert.equal(view.thirdParty, true);
    assert.equal(JSON.stringify(view).includes("sekret"), false);
  });

  it("treats a missing model list as unknown third-party access", () => {
    const view = parseAccount("Plan: Plus", "", false);
    assert.equal(view.plan, "plus");
    assert.equal(view.thirdParty, null);
    assert.equal(view.cli, null);
  });

  it("classifies plan names", () => {
    assert.equal(parsePlan("Cursor Plus"), "plus");
    assert.equal(parsePlan("Pro+"), "legacy");
    assert.equal(parsePlan("Teams"), "teams");
    assert.equal(parsePlan(""), "unknown");
    assert.deepEqual(parseModelList("* composer-2.5  included\nmodel\n"), ["composer-2.5"]);
  });
});

describe("multi-harness graceful behavior", () => {
  it("returns ready unknown account with non-error guidance when Cursor CLI is absent", async () => {
    const originalPath = process.env.PATH;
    process.env.PATH = "";
    try {
      const tool = modelsProvider.tools.find((t) => t.name === "models_account");
      assert.ok(tool);
      const res = (await tool.run({}, makeContext(modelsProvider, tool))) as Record<
        string,
        unknown
      >;
      if (res.cli === null) {
        assert.equal(res.plan, "unknown");
        assert.equal(res.ready, true);
        assert.match(String(res.note), /Outside Cursor/);
      } else {
        assert.equal(res.ready, true);
      }
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it("falls back to medium-effort defaults when account is unknown outside Cursor", () => {
    const unknownAccount = account({
      plan: "unknown",
      includedRemaining: null,
      thirdParty: null,
      models: [],
      cli: null,
    });
    const routine = route({ task: "routine", account: unknownAccount, subagents: SUBAGENTS });
    assert.equal(routine.model, "composer-2.5");
    assert.equal(routine.effort, "medium");
    assert.equal(routine.taskModel, null);
    assert.equal(routine.fast, false);

    const hard = route({ task: "hard", account: unknownAccount, subagents: SUBAGENTS });
    assert.equal(hard.model, "grok-4.7");
    assert.equal(hard.effort, "medium");
    assert.equal(hard.taskModel, null);
    assert.equal(hard.fast, false);
  });

  it("never suggests Cursor model slugs when called from non-Cursor harnesses (Codex, Antigravity, etc.)", async () => {
    assert.equal(nonCursorCaller({ name: "codex" }), "codex");
    assert.equal(nonCursorCaller({ name: "OpenAI Codex Desktop" }), "OpenAI Codex Desktop");
    assert.equal(nonCursorCaller({ name: "antigravity" }), "antigravity");
    assert.equal(nonCursorCaller({ name: "claude-code" }), "claude-code");
    assert.equal(nonCursorCaller({ name: "cursor" }), null);
    assert.equal(nonCursorCaller(undefined), null);

    const tool = modelsProvider.tools.find((t) => t.name === "models_route");
    assert.ok(tool);
    const ctx = makeContext(modelsProvider, tool, undefined, { name: "codex" });
    const res = (await tool.run({ task: "implementation" }, ctx)) as {
      applicable?: boolean;
      model: string | null;
      taskModel: string | null;
      billing: string;
      reason: string;
    };
    assert.equal(res.applicable, false);
    assert.equal(res.model, null);
    assert.equal(res.taskModel, null);
    assert.equal(res.billing, "harness");
    assert.match(res.reason, /codex/i);
    assert.match(res.reason, /does not apply/i);
  });
});

describe("model routing", () => {
  it("keeps routine work on Composer and implementation on Grok medium", () => {
    const routine = route({ task: "routine", account: account(), subagents: SUBAGENTS });
    assert.equal(routine.model, "composer-2.5");
    assert.equal(routine.effort, "medium");
    assert.equal(routine.taskModel, null);
    assert.equal(routine.billing, "included");
    const impl = route({ task: "implementation", account: account(), subagents: SUBAGENTS });
    assert.equal(impl.model, "grok-4.7");
    assert.equal(impl.effort, "medium");
    assert.equal(impl.taskModel, null);
  });

  it("does not raise effort on Plus even for hard work", () => {
    const hard = route({ task: "hard", account: account(), subagents: SUBAGENTS });
    assert.equal(hard.effort, "medium");
    assert.equal(hard.taskModel, null);
    assert.equal(hard.billing, "included");
  });

  it("uses high effort on Premium when the included pool has room", () => {
    const hard = route({
      task: "hard",
      account: account({ plan: "premium", thirdParty: true, includedRemaining: 70 }),
      subagents: SUBAGENTS,
    });
    assert.equal(hard.model, "grok-4.7");
    assert.equal(hard.effort, "high");
    assert.equal(hard.taskModel, "grok-4.7-high-fast");
    assert.equal(hard.fast, false);
  });

  it("drops to Composer when the included pool is nearly spent", () => {
    const hard = route({
      task: "hard",
      account: account({ plan: "ultra", includedRemaining: 10 }),
      subagents: SUBAGENTS,
    });
    assert.equal(hard.model, "composer-2.5");
    assert.equal(hard.billing, "included");
  });

  it("spends credit only for a named third-party model the plan lists", () => {
    const named = route({
      task: "frontier",
      prefer: "claude-opus-5-5",
      account: account({ plan: "premium", thirdParty: true, includedRemaining: 70 }),
      subagents: SUBAGENTS,
    });
    assert.equal(named.billing, "credit");
    assert.equal(named.taskModel, "claude-opus-5-5-medium");
    const longest = route({
      task: "frontier",
      prefer: "claude-opus-5-5",
      account: account({ plan: "premium", thirdParty: true, includedRemaining: 70 }),
      subagents: ["claude", "model-fastx", "model-alpha", "claude-opus-5-5-medium-fast"],
    });
    assert.equal(longest.taskModel, "claude-opus-5-5-medium-fast");
    const tie = route({
      task: "frontier",
      prefer: "model",
      account: account({ plan: "premium", thirdParty: true, includedRemaining: 70 }),
      subagents: ["model-fastx", "model-alpha"],
    });
    assert.equal(tie.taskModel, "model-alpha");
    const blocked = route({
      task: "frontier",
      prefer: "gpt-5.6-sol",
      account: account(),
      subagents: SUBAGENTS,
    });
    assert.equal(blocked.billing, "blocked");
    assert.equal(blocked.model, "grok-4.7");
  });

  it("stays on Grok when frontier work names no third-party model", () => {
    const routeResult = route({
      task: "frontier",
      account: account({ plan: "premium", thirdParty: true, includedRemaining: 70 }),
      subagents: SUBAGENTS,
    });
    assert.equal(routeResult.model, "grok-4.7");
    assert.equal(routeResult.effort, "high");
    assert.equal(routeResult.billing, "included");
  });

  it("stays on an included model when the model list is missing", () => {
    const named = route({
      task: "frontier",
      prefer: "claude-opus-5-5",
      account: account({ plan: "premium", thirdParty: null, models: [], includedRemaining: 70 }),
      subagents: SUBAGENTS,
    });
    assert.equal(named.billing, "blocked");
    assert.equal(named.model, "grok-4.7");
    const unnamed = route({
      task: "frontier",
      account: account({ plan: "premium", thirdParty: null, models: [], includedRemaining: 70 }),
      subagents: SUBAGENTS,
    });
    assert.equal(unnamed.billing, "included");
    assert.equal(unnamed.model, "grok-4.7");
    assert.match(unnamed.reason, /model list is missing/);
  });
});

describe("models_route identifier validation", () => {
  it("accepts strict subagent and model slugs and rejects display names with actionable guidance", async () => {
    for (const valid of [
      "evp-rd",
      "code-reviewer",
      "code_reviewer",
      "grok-4.7-high-fast",
      "claude-opus-5-5-medium",
      "gpt-5.6-sol-high",
      "provider:model+v1",
    ]) {
      assert.doesNotThrow(() => assertValidModelIdentifier(valid, "subagents[0]", "subagent"));
    }

    for (const bad of ["Code Reviewer", "EVP R&D", "Claude Opus 4.5 (High)", "-leading", ""]) {
      await assert.rejects(
        () =>
          callTool(modelsProvider, modelsProvider.tools, "models_route", {
            task: "hard",
            subagents: [bad],
          }),
        (err: unknown) =>
          err instanceof ToolError &&
          /subagents\[0\]/.test(err.message) &&
          /evp-rd/.test(err.message) &&
          /code-reviewer/.test(err.message) &&
          /not display names/.test(err.message),
      );
    }

    await assert.rejects(
      () =>
        callTool(modelsProvider, modelsProvider.tools, "models_route", {
          task: "frontier",
          prefer: "Claude Opus 4.5",
        }),
      (err: unknown) =>
        err instanceof ToolError &&
        /prefer/.test(err.message) &&
        /grok-4\.7/.test(err.message) &&
        /not display names/.test(err.message),
    );
  });
});
