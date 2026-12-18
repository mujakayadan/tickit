// GENERATED from packages/core/run-guard.ts by scripts/sync-core.ts. Edit the source, then run `pnpm run sync`.
import provider from "../../provider.ts";
import { loadConfig } from "./config.ts";
import { runHook } from "./hook-runtime.ts";
import { decideOwnMcp, evaluateShell, shellResponse } from "./policy.ts";

runHook(
  {
    beforeMcp: (payload) => decideOwnMcp(provider, payload, loadConfig()) ?? { decision: "allow" },
    beforeShell: (payload) =>
      shellResponse(
        evaluateShell(payload.command, provider.shellRules ?? [], payload),
        provider.displayName,
      ),
  },
  { failClosed: ["beforeMcp", "beforeShell"] },
);
