import { runHook } from "../lib/core/hook-runtime.ts";
import { workspaceHandoffDigest } from "../store.ts";

runHook({
  sessionStart: (payload) => {
    const digest = workspaceHandoffDigest(payload.cwd ?? payload.workspaceRoots?.[0]);
    return digest ? { additionalContext: digest } : {};
  },
});
