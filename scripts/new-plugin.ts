#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localIdentity } from "../packages/core/identity.ts";
import { PLUGINS_DIR, REPO_ROOT } from "./lib.ts";

const [id, bin, displayName = id] = process.argv.slice(2);
if (!id || !/^[a-z][a-z0-9]{1,30}$/.test(id) || !bin) {
  console.error(
    'Usage: pnpm run new-plugin -- <provider-id> <cli-binary> "<Display Name>"\n  e.g. pnpm run new-plugin -- cloudflare wrangler "Cloudflare"',
  );
  process.exit(64);
}
const name = `ops-${id}`;
const root = join(PLUGINS_DIR, name);
if (existsSync(root)) {
  console.error(`${root} already exists`);
  process.exit(1);
}

const suiteVersion = (
  JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { version: string }
).version;

const files: Record<string, string> = {
  ".litemcp/plugin.json": JSON.stringify(
    {
      name,
      displayName: `Ops: ${displayName}`,
      version: suiteVersion,
      description: `${displayName} operations with separate read and write MCP servers and ${bin} guardrails.`,
      author: { name: localIdentity().names[0] ?? "Maintainer" },
      license: "MIT",
      keywords: [id],
      category: "developer-tools",
    },
    null,
    2,
  ),
  "hooks/hooks.json": JSON.stringify(
    {
      version: 1,
      hooks: {
        beforeMcp: [
          {
            command: "node ./lib/core/run-guard.ts beforeMcp",
            timeoutSec: 10,
            failClosed: true,
          },
        ],
        beforeShell: [
          {
            command: "node ./lib/core/run-guard.ts beforeShell",
            commandMatcher: `\\b${bin}(\\.exe|\\.cmd)?\\s`,
            timeoutSec: 10,
            failClosed: true,
          },
        ],
      },
    },
    null,
    2,
  ),
  "provider.ts": `import { tool } from "./lib/core/schema-helpers.ts";
import type { Provider, ShellRule } from "./lib/core/types.ts";

const tools = [
  tool({
    name: "${id}_whoami",
    title: "Current ${displayName} identity",
    tier: "read",
    description: "Return the authenticated ${displayName} identity for this tier's credentials.",
    run: (_a, { cli }) => cli(["whoami"], { parse: "auto" }),
  }),
];

const cli = String.raw\`\\b${bin}(\\.exe|\\.cmd)?\\s+\`;
const shellRules: ShellRule[] = [
  {
    id: "${id}-delete",
    decision: "ask",
    re: new RegExp(\`\${cli}.*\\\\b(delete|rm|destroy)\\\\b\`, "i"),
    reason: "Deleting ${displayName} resources.",
  },
];

const provider: Provider = {
  id: "${id}",
  displayName: "${displayName}",
  version: "0.1.0",
  bin: "${bin}",
  setup: [{ bin: "${bin}", docs: "https://example.com/install-${bin}" }],
  onboarding: {
    whoami: "${id}_whoami",
    signIn: { command: "${bin} login" },
  },
  baseEnv: { NO_COLOR: "1" },
  instructions: {
    read: "Read-only ${displayName} access.",
    write: "${displayName} write access; every call requires approval.",
  },
  tools,
  shellRules,
};

export default provider;
`,
  "evals/policy.json": JSON.stringify(
    [
      {
        name: "read tool allowed",
        event: "beforeMcp",
        input: { mcpServer: `ops-${id}-read`, mcpTool: `${id}_whoami`, toolInput: {} },
        expect: { decision: "allow" },
      },
    ],
    null,
    2,
  ),
};

for (const [rel, content] of Object.entries(files)) {
  const path = join(root, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${content}\n`);
}

const suitePath = join(REPO_ROOT, ".litemcp", "suite.json");
const suite = JSON.parse(readFileSync(suitePath, "utf8")) as {
  plugins: { name?: string; source: string }[];
};
suite.plugins.push({ name, source: `./plugins/${name}` });
writeFileSync(suitePath, `${JSON.stringify(suite, null, 2)}\n`);

console.log(
  `Created plugins/${name}. Next: edit provider.ts (tools, setup recipes with pnpm/winget/brew, onboarding sign-in), add it to the providers list in test/providers.test.ts, add skills/, then run \`pnpm run sync && pnpm run ci\` (sync also writes mcp.json).`,
);
