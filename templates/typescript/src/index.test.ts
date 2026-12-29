import { describe, expect, it } from "vitest";
import { run } from "./index.ts";

describe("run", () => {
  it("returns exit code 0", () => {
    expect(run([])).toBe(0);
  });
});
