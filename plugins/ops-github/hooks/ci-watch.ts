import { githubCiWatchHooks } from "../ci-watch.ts";
import { runHook } from "../lib/core/hook-runtime.ts";

runHook(githubCiWatchHooks());
