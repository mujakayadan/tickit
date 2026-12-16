import { controlGapHooks } from "../gap-report.ts";
import { runHook } from "../lib/core/hook-runtime.ts";

runHook(controlGapHooks());
