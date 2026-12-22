import { randomUUID } from "node:crypto";
import { SERVE_ORIGIN, serveToken } from "../packages/core/suite.ts";
import { isHubConnectionRefused } from "./serve-client.ts";

const checks = {
  control: {
    tool: "control_status",
    valid: (data: Record<string, unknown>) => Array.isArray(data.plugins) && !!data.suite,
  },
  github: {
    tool: "github_whoami",
    valid: (data: Record<string, unknown>) => typeof data.login === "string" && !!data.login.trim(),
  },
};
type Result = {
  jsonrpc?: unknown;
  id?: unknown;
  error?: unknown;
  result?: { tools?: unknown; isError?: unknown; content?: { type?: string; text?: string }[] };
};
class Unavailable extends Error {}
async function rpc(
  route: string,
  token: string,
  request: typeof fetch,
  method: string,
  tool: string,
) {
  const id = randomUUID();
  const response = await request(`${SERVE_ORIGIN}/mcp/${route}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(6000),
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(method === "tools/call" ? { params: { name: tool, arguments: {} } } : {}),
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    if ([502, 503, 504].includes(response.status)) throw new Unavailable();
    throw Error("Access denied");
  }
  const message = (await response.json()) as Result;
  if (
    message?.jsonrpc !== "2.0" ||
    message.id !== id ||
    message.error ||
    !message.result ||
    message.result.isError
  )
    throw Error("Invalid reply");
  return message.result;
}
export async function investigationProbe(route: string, request = fetch, credential = serveToken) {
  if (!Object.hasOwn(checks, route)) throw Error("Choose control or github");
  const check = checks[route as keyof typeof checks];
  const run = randomUUID(),
    started = Date.now(),
    attempts: { step: string; elapsedMs: number }[] = [];
  const result = (ok: boolean, fix?: string) => ({
    ok,
    run,
    route,
    tool: check.tool,
    at: new Date(started).toISOString(),
    elapsedMs: Date.now() - started,
    attempts,
    ...(fix ? { fix } : {}),
  });
  let first: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    let step = "credential";
    const start = Date.now();
    try {
      const token = credential();
      if (!token || (first && token !== first))
        return result(
          false,
          "Check the hub credential in this worker. Revalidate before resuming.",
        );
      first = token;
      step = "discovery";
      const { tools } = await rpc(route, token, request, "tools/list", check.tool);
      if (
        !Array.isArray(tools) ||
        !tools.some(
          (t: unknown) => t && typeof t === "object" && "name" in t && t.name === check.tool,
        )
      )
        return result(false, "Check the selected read plugin and reload the worker.");
      step = "read";
      const response = await rpc(route, token, request, "tools/call", check.tool);
      const item = response.content?.[0];
      if (item?.type !== "text" || !item.text || !check.valid(JSON.parse(item.text)))
        throw Error("No evidence");
      step = "verified";
      return result(true);
    } catch (error) {
      const refused = isHubConnectionRefused(error);
      const transient =
        refused ||
        error instanceof Unavailable ||
        (error instanceof DOMException && error.name === "TimeoutError") ||
        (error instanceof TypeError &&
          error.cause instanceof Error &&
          "code" in error.cause &&
          String(error.cause.code) === "ECONNRESET");
      if (!transient || attempt === 1)
        return result(
          false,
          refused
            ? "Read hub refused connection (ECONNREFUSED — may have stopped after idle timeout on a resumed session). Run `ops serve --background` (or `ops serve --restart`), verify `ops status`, and retry."
            : step === "read"
              ? "Verify read-only provider sign-in and scope, then repeat the probe."
              : "Check ops status and the worker credential. Stop this route until verified.",
        );
    } finally {
      attempts.push({ step, elapsedMs: Date.now() - start });
    }
  }
  throw Error("Attempt limit");
}
