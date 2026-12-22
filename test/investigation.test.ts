import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { investigationProbe } from "../scripts/investigation.ts";

const token = randomUUID();
function fixture(fault: string) {
  let count = 0;
  const fetcher: typeof fetch = async (url, init) => {
    expect(String(url)).toBe("http://127.0.0.1:47821/mcp/github");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    const { method, id, params } = JSON.parse(String(init?.body));
    count++;
    if (fault === "expired") return new Response(null, { status: 401 });
    if (method === "tools/list")
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { tools: fault === "absent" ? [] : [{ name: "github_whoami" }] },
      });
    expect(params).toEqual({ name: "github_whoami", arguments: {} });
    if (count === 2 && fault === "transient") return new Response(null, { status: 503 });
    if (fault === "timeout") throw new DOMException("deadline", "TimeoutError");
    return Response.json({
      jsonrpc: "2.0",
      id: fault === "mismatch" ? "other" : id,
      result: {
        isError: fault === "denied",
        content: [
          { type: "text", text: JSON.stringify({ login: fault === "invalid" ? null : token }) },
        ],
      },
    });
  };
  return fetcher;
}
it("revalidates one transient read and keeps identity data out of the report", async () => {
  const result = await investigationProbe("github", fixture("transient"), () => token);
  expect(result.ok).toBe(true);
  expect(result.attempts.map((a) => a.step)).toEqual(["read", "verified"]);
  expect(JSON.stringify(result)).not.toContain(token);
});
it.each(["expired", "absent", "denied", "invalid", "mismatch", "timeout"])(
  "fails closed on %s",
  async (fault) => {
    const result = await investigationProbe("github", fixture(fault), () => token);
    expect(result.ok).toBe(false);
    expect(result.attempts).toHaveLength(fault === "timeout" ? 2 : 1);
    expect(JSON.stringify(result)).not.toContain(token);
  },
);
it("refuses arbitrary routes and changed credentials", async () => {
  await expect(investigationProbe("other", fixture(""), () => token)).rejects.toThrow();
  let once = true;
  const result = await investigationProbe("github", fixture("transient"), () => {
    if (once) {
      once = false;
      return token;
    }
    return randomUUID();
  });
  expect(result.ok).toBe(false);
  expect(result.attempts.at(-1)?.step).toBe("credential");
});

it("retries AggregateError ECONNREFUSED and returns ops serve --background recovery guidance", async () => {
  const refusedFetch: typeof fetch = async () => {
    throw new TypeError("fetch failed", {
      cause: new AggregateError(
        [
          Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:47821"), {
            code: "ECONNREFUSED",
          }),
        ],
        "",
      ),
    });
  };
  const result = await investigationProbe("github", refusedFetch, () => token);
  expect(result.ok).toBe(false);
  expect(result.attempts).toHaveLength(2);
  expect(result.fix).toContain("ops serve --background");
});
