import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { describe, it, vi } from "vitest";
import { deepMerge, loadConfig } from "../packages/core/config.ts";
import { callTool, toolsForTier } from "../packages/core/mcp-server.ts";
import { ToolError as CoreToolError } from "../packages/core/schema-helpers.ts";
import {
  buildCreateThreadFrame,
  buildTriggerAiResponseFrame,
  createThread,
  getDocumentText,
  getThreadStatus,
  listMessages,
  mimeTypeForFileName,
  type PaginatedSlice,
  replyToThread,
  saveDocumentText,
  scanDocumentText,
  uploadFile,
  waitForThread,
} from "../plugins/ops-inhouse/client.ts";
import { ToolError } from "../plugins/ops-inhouse/lib/core/schema-helpers.ts";
import inhouse from "../plugins/ops-inhouse/provider.ts";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.sig123`;
}

function makeEnv(dir: string): { env: NodeJS.ProcessEnv; token: string } {
  const token = makeJwt({ sub: "user_1", exp: Math.floor(Date.now() / 1000) + 3600 });
  return {
    token,
    env: {
      OPS_HOME: join(dir, "ops-home"),
      INHOUSE_ACCESS_TOKEN: token,
    },
  };
}

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "inhouse-thread-test-"));
  return fn(dir).finally(() => {
    rmSync(dir, { recursive: true, force: true });
  });
}

describe("buildCreateThreadFrame", () => {
  it("builds chat/create-thread frame with optional gpt_context_id", () => {
    assert.deepEqual(buildCreateThreadFrame(undefined, "abc123"), {
      action: "chat/create-thread",
      payload: {},
      trigger_ws_message_id: "abc123",
    });

    assert.deepEqual(buildCreateThreadFrame("ctx-42", "xyz789"), {
      action: "chat/create-thread",
      payload: { gpt_context_id: "ctx-42" },
      trigger_ws_message_id: "xyz789",
    });
  });
});

function withScriptedWs<T>(
  respond: (triggerId: string) => unknown,
  fn: (setRespond: (next: (triggerId: string) => unknown) => void) => Promise<T>,
  greeting?: string,
): Promise<T> {
  const origWs = globalThis.WebSocket;
  let current = respond;

  class ScriptedWebSocket {
    private listeners = new Map<string, ((ev: { data?: string }) => void)[]>();
    constructor() {
      queueMicrotask(() => {
        this.emit("open", {});
        if (greeting !== undefined) this.emit("message", { data: greeting });
      });
    }
    addEventListener(type: string, cb: (ev: { data?: string }) => void): void {
      const list = this.listeners.get(type) ?? [];
      list.push(cb);
      this.listeners.set(type, list);
    }
    send(raw: string): void {
      const frame = JSON.parse(raw) as { trigger_ws_message_id: string };
      queueMicrotask(() => {
        this.emit("message", { data: JSON.stringify(current(frame.trigger_ws_message_id)) });
      });
    }
    close(): void {}
    private emit(type: string, ev: { data?: string }): void {
      for (const cb of this.listeners.get(type) ?? []) cb(ev);
    }
  }

  globalThis.WebSocket = ScriptedWebSocket as unknown as typeof WebSocket;
  return fn((next) => {
    current = next;
  }).finally(() => {
    globalThis.WebSocket = origWs;
  });
}

describe("createThread", () => {
  it("creates a thread via WS and updates title via REST when title is provided", async () => {
    await withTempDir(async (dir) => {
      const { env, token } = makeEnv(dir);
      const origWs = globalThis.WebSocket;
      const origFetch = globalThis.fetch;
      const sentFrames: unknown[] = [];
      const wsUrls: string[] = [];
      const fetchCalls: { url: string; method: string; body: string | null }[] = [];

      class FakeWebSocket {
        private listeners = new Map<string, ((ev: { data?: string }) => void)[]>();
        constructor(url: string) {
          wsUrls.push(url);
          queueMicrotask(() => this.emit("open", {}));
        }
        addEventListener(type: string, cb: (ev: { data?: string }) => void): void {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        }
        send(raw: string): void {
          const frame = JSON.parse(raw) as { trigger_ws_message_id: string };
          sentFrames.push(frame);
          queueMicrotask(() => {
            this.emit("message", {
              data: JSON.stringify({
                action: "chat/thread-created",
                trigger_ws_message_id: frame.trigger_ws_message_id,
                payload: { thread_id: "12345678-1234-1234-1234-123456789012" },
              }),
            });
          });
        }
        close(): void {}
        private emit(type: string, ev: { data?: string }): void {
          for (const cb of this.listeners.get(type) ?? []) cb(ev);
        }
      }

      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        fetchCalls.push({
          url,
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : null,
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      try {
        const untitled = await createThread(undefined, undefined, env);
        assert.equal(untitled.threadId, "12345678-1234-1234-1234-123456789012");
        assert.equal(untitled.title, null);
        assert.equal(untitled.gptContextId, null);
        assert.equal(untitled.ackAction, "chat/thread-created");
        assert.equal(fetchCalls.length, 0);
        assert.equal(wsUrls[0], `wss://api.inhouse.ai/ws?token=${encodeURIComponent(token)}`);

        const titled = await createThread("  Vendor Demand Letter  ", "ctx_9", env);
        assert.equal(titled.threadId, "12345678-1234-1234-1234-123456789012");
        assert.equal(titled.title, "Vendor Demand Letter");
        assert.equal(titled.gptContextId, "ctx_9");
        assert.equal(fetchCalls.length, 1);
        assert.equal(
          fetchCalls[0]?.url,
          "https://api.inhouse.ai/api/thread/12345678-1234-1234-1234-123456789012/update-title",
        );
        assert.equal(fetchCalls[0]?.method, "POST");
        assert.equal(fetchCalls[0]?.body, JSON.stringify({ title: "Vendor Demand Letter" }));
        assert.deepEqual((sentFrames[1] as { payload: unknown }).payload, {
          gpt_context_id: "ctx_9",
        });
      } finally {
        globalThis.WebSocket = origWs;
        globalThis.fetch = origFetch;
      }
    });
  });

  it("surfaces chat/thread-not-created, free_thread_limit_reached, and auth remediation", async () => {
    await withTempDir(async (dir) => {
      const { env, token } = makeEnv(dir);
      const origWs = globalThis.WebSocket;
      let mode: "limit" | "auth" | "close" = "limit";

      class FakeWebSocket {
        private listeners = new Map<string, ((ev: { data?: string }) => void)[]>();
        constructor() {
          queueMicrotask(() => this.emit("open", {}));
        }
        addEventListener(type: string, cb: (ev: { data?: string }) => void): void {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        }
        send(raw: string): void {
          const frame = JSON.parse(raw) as { trigger_ws_message_id: string };
          queueMicrotask(() => {
            if (mode === "limit") {
              this.emit("message", {
                data: JSON.stringify({
                  action: "chat/thread-not-created",
                  trigger_ws_message_id: frame.trigger_ws_message_id,
                  payload: { reason: "free_thread_limit_reached", message: "Upgrade plan" },
                }),
              });
              return;
            }
            if (mode === "auth") {
              this.emit("message", {
                data: JSON.stringify({
                  action: "chat/thread-not-created",
                  trigger_ws_message_id: frame.trigger_ws_message_id,
                  payload: { error: "401 Unauthorized: invalid token" },
                }),
              });
              return;
            }
            this.emit("close", {});
          });
        }
        close(): void {}
        private emit(type: string, ev: { data?: string }): void {
          for (const cb of this.listeners.get(type) ?? []) cb(ev);
        }
      }

      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;

      try {
        await assert.rejects(
          () => createThread(undefined, "../bad", env),
          (err: unknown) => err instanceof ToolError && err.message.includes("gptContextId"),
        );

        await assert.rejects(
          () => createThread("Test", undefined, env),
          (err: unknown) =>
            err instanceof ToolError &&
            err.message.includes("chat/thread-not-created") &&
            err.message.includes("free_thread_limit_reached"),
        );

        mode = "auth";
        await assert.rejects(
          () => createThread("Test", undefined, env),
          (err: unknown) =>
            err instanceof ToolError &&
            err.message.includes("ops inhouse login") &&
            !err.message.includes(token),
        );

        mode = "close";
        await assert.rejects(
          () => createThread("Test", undefined, env),
          (err: unknown) =>
            err instanceof ToolError && err.message.includes("closed before Inhouse confirmed"),
        );
      } finally {
        globalThis.WebSocket = origWs;
      }
    });
  });

  it("parses live status_code/payload.type envelopes for thread creation and rejections", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      await withScriptedWs(
        (triggerId) => ({
          trigger_ws_message_id: triggerId,
          status_code: 200,
          payload: {
            type: "chat_created",
            thread_id: "3b96e9ae-f9b0-462e-ac31-9f55e52900fa",
          },
        }),
        async (setRespond) => {
          const created = await createThread(undefined, undefined, env);
          assert.equal(created.threadId, "3b96e9ae-f9b0-462e-ac31-9f55e52900fa");
          assert.equal(created.ackAction, "chat_created");

          setRespond((triggerId) => ({
            trigger_ws_message_id: triggerId,
            status_code: 400,
            payload: {
              type: "thread_not_created",
              detail: "Workspace thread quota exceeded",
            },
          }));
          await assert.rejects(
            () => createThread(undefined, undefined, env),
            (err: unknown) =>
              err instanceof ToolError &&
              err.message.includes("thread_not_created") &&
              err.message.includes("Workspace thread quota exceeded"),
          );

          setRespond((triggerId) => ({
            trigger_ws_message_id: triggerId,
            status_code: 401,
            payload: {
              type: "chat_created",
              thread_id: "3b96e9ae-f9b0-462e-ac31-9f55e52900fa",
            },
            detail: "Expired JWT",
          }));
          await assert.rejects(
            () => createThread(undefined, undefined, env),
            (err: unknown) =>
              err instanceof ToolError &&
              err.message.includes("Expired JWT") &&
              err.message.includes("ops inhouse login"),
          );
        },
        "Connection successful!",
      );
    });
  });
});

describe("uploadFile attachment status polling", () => {
  it("polls check-attachment-status when complete returns pending/processing", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const sample = join(dir, "contract.pdf");
      writeFileSync(sample, "pdf-bytes");

      const origFetch = globalThis.fetch;
      let checkCount = 0;
      const urls: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        urls.push(url);
        if (url.endsWith("/api/get-presigned-upload-url")) {
          return new Response(
            JSON.stringify({ url: "https://s3.example.test/upload", storage_id: "stor-77" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === "https://s3.example.test/upload") {
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("/api/attachments/stor-77/complete")) {
          return new Response(JSON.stringify({ upload_confirmed: true, status: "pending" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/api/stor-77/check-attachment-status")) {
          checkCount += 1;
          const status = checkCount === 1 ? "processing" : "ready";
          return new Response(JSON.stringify({ status }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      vi.useFakeTimers();
      try {
        const promise = uploadFile(sample, undefined, env);
        await vi.advanceTimersByTimeAsync(2500);
        const result = await promise;
        assert.deepEqual(result, {
          storageId: "stor-77",
          name: "contract.pdf",
          bytes: 9,
          status: "ready",
        });
        assert.equal(checkCount, 2);
        assert.ok(urls.includes("https://api.inhouse.ai/api/stor-77/check-attachment-status"));
      } finally {
        vi.useRealTimers();
        globalThis.fetch = origFetch;
      }
    });
  });

  it("fails cleanly on failed attachment status or timeout", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const sample = join(dir, "broken.pdf");
      writeFileSync(sample, "bad-bytes");

      const origFetch = globalThis.fetch;
      let mode: "fail-on-poll" | "always-pending" = "fail-on-poll";

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/get-presigned-upload-url")) {
          return new Response(
            JSON.stringify({ url: "https://s3.example.test/upload", storage_id: "stor-88" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === "https://s3.example.test/upload") {
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("/api/attachments/stor-88/complete")) {
          return new Response(JSON.stringify({ upload_confirmed: true, status: "processing" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.endsWith("/api/stor-88/check-attachment-status")) {
          if (mode === "fail-on-poll") {
            return new Response(JSON.stringify({ status: "failed", error: "unreadable pdf" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ status: "pending" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      vi.useFakeTimers();
      try {
        const failPromise = uploadFile(sample, undefined, env);
        const failHandled = failPromise.catch((err) => err);
        await vi.advanceTimersByTimeAsync(1500);
        const failErr = await failHandled;
        assert.ok(failErr instanceof ToolError);
        assert.ok(failErr.message.includes("failed"));
        assert.ok(failErr.message.includes("unreadable pdf"));

        mode = "always-pending";
        const timeoutPromise = uploadFile(sample, undefined, env);
        const timeoutHandled = timeoutPromise.catch((err) => err);
        await vi.advanceTimersByTimeAsync(21_000);
        const timeoutErr = await timeoutHandled;
        assert.ok(timeoutErr instanceof ToolError);
        assert.ok(timeoutErr.message.includes("still pending"));
      } finally {
        vi.useRealTimers();
        globalThis.fetch = origFetch;
      }
    });
  });
});

describe("getThreadStatus, waitForThread, and getDocumentText", () => {
  it("reads thread status and rejects malformed threadId", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      let seenUrl = "";

      globalThis.fetch = (async (input: string | URL | Request) => {
        seenUrl = typeof input === "string" ? input : input.toString();
        return new Response(
          JSON.stringify({
            thread_id: "12345678-1234-1234-1234-123456789012",
            ai_processing: true,
            action: "WAIT",
            thread_status: "running",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        await assert.rejects(
          () => getThreadStatus("../bad", env),
          (err: unknown) => err instanceof ToolError && err.message.includes("threadId"),
        );
        assert.equal(seenUrl, "");

        const status = await getThreadStatus("12345678-1234-1234-1234-123456789012", env);
        assert.deepEqual(status, {
          threadId: "12345678-1234-1234-1234-123456789012",
          aiProcessing: true,
          action: "WAIT",
          threadStatus: "running",
        });
        assert.equal(
          seenUrl,
          "https://api.inhouse.ai/api/thread/12345678-1234-1234-1234-123456789012/status",
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("waitForThread polls until ready and fetches messages, handles timeout, and throws on error", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      let statusPollCount = 0;
      let scenario: "becomes-ready" | "stays-waiting" | "errors" = "becomes-ready";

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith(`/api/thread/${threadId}/status`)) {
          statusPollCount += 1;
          if (scenario === "errors") {
            return new Response(
              JSON.stringify({
                thread_id: threadId,
                ai_processing: false,
                action: "ERROR",
                thread_status: "failed",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (scenario === "stays-waiting" || statusPollCount < 3) {
            return new Response(
              JSON.stringify({
                thread_id: threadId,
                ai_processing: true,
                action: "WAIT",
                thread_status: "processing",
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              thread_id: threadId,
              ai_processing: false,
              action: "REPLY",
              thread_status: "active",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url.includes(`/api/thread/${threadId}/list-messages`)) {
          return new Response(
            JSON.stringify({ messages: [{ role: "assistant", content: "Draft ready" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      vi.useFakeTimers();
      try {
        const readyPromise = waitForThread(threadId, 10, env);
        await vi.advanceTimersByTimeAsync(5_500);
        const ready = await readyPromise;
        assert.equal(ready.completed, true);
        assert.equal(ready.aiProcessing, false);
        assert.equal(ready.action, "REPLY");
        assert.deepEqual(ready.messages, {
          messages: [{ role: "assistant", content: "Draft ready" }],
        });
        assert.equal(statusPollCount, 3);

        // Timeout returns completed: false with hint (clamped down to 5s minimum when 1s passed).
        scenario = "stays-waiting";
        statusPollCount = 0;
        const waitPromise = waitForThread(threadId, 1, env);
        await vi.advanceTimersByTimeAsync(5_500);
        const timedOut = await waitPromise;
        assert.equal(timedOut.completed, false);
        assert.equal(timedOut.aiProcessing, true);
        assert.equal(timedOut.action, "WAIT");
        assert.ok(timedOut.hint?.includes("inhouse_thread_wait"));
        assert.equal(statusPollCount, 3);

        scenario = "errors";
        await assert.rejects(
          () => waitForThread(threadId, 10, env),
          (err: unknown) => err instanceof ToolError && err.message.includes("failed"),
        );
      } finally {
        vi.useRealTimers();
        globalThis.fetch = origFetch;
      }
    });
  });

  it("getDocumentText calls /document/get-text with optional ?version= and validates ids", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const urls: string[] = [];

      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        urls.push(url);
        return new Response(JSON.stringify({ doc_id: "doc-9", text: "Letter body" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      try {
        const threadId = "12345678-1234-1234-1234-123456789012";
        const latest = await getDocumentText(threadId, "doc-9", undefined, env);
        assert.deepEqual(latest, { doc_id: "doc-9", text: "Letter body" });

        await getDocumentText(threadId, "doc-9", 2, env);
        assert.deepEqual(urls, [
          `https://api.inhouse.ai/api/thread/${threadId}/document/get-text/doc-9`,
          `https://api.inhouse.ai/api/thread/${threadId}/document/get-text/doc-9?version=2`,
        ]);

        await assert.rejects(
          () => getDocumentText(threadId, "../bad", undefined, env),
          (err: unknown) => err instanceof ToolError && err.message.includes("docId"),
        );
        await assert.rejects(
          () => getDocumentText(threadId, "doc-9", 0, env),
          (err: unknown) => err instanceof ToolError && err.message.includes("version"),
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("getDocumentText preserves <=45k payloads and slices >45k or paginated payloads", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      const longText = `${"A".repeat(45_000)}${"B".repeat(45_000)}${"C".repeat(2_000)}`;
      let payload: unknown = { docId: "doc-exact", text: "X".repeat(45_000) };

      globalThis.fetch = (async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      try {
        const exact = await getDocumentText(threadId, "doc-exact", undefined, env);
        assert.deepEqual(exact, { docId: "doc-exact", text: "X".repeat(45_000) });

        payload = {
          docId: "doc-big",
          version: 3,
          title: "Long Motion",
          markdown: longText,
        };
        const page1 = (await getDocumentText(threadId, "doc-big", 3, env)) as PaginatedSlice;
        assert.equal(page1.docId, "doc-big");
        assert.equal(page1.version, 3);
        assert.equal(page1.title, "Long Motion");
        assert.equal("markdown" in page1, false);
        assert.equal(page1.offset, 0);
        assert.equal(page1.limit, 45_000);
        assert.equal(page1.totalChars, 92_000);
        assert.equal(page1.returnedChars, 45_000);
        assert.equal(page1.hasMore, true);
        assert.equal(page1.nextOffset, 45_000);
        assert.equal(page1.text, "A".repeat(45_000));

        const page2 = (await getDocumentText(threadId, "doc-big", 3, env, {
          offset: page1.nextOffset ?? 0,
        })) as PaginatedSlice;
        assert.equal(page2.offset, 45_000);
        assert.equal(page2.returnedChars, 45_000);
        assert.equal(page2.hasMore, true);
        assert.equal(page2.nextOffset, 90_000);
        assert.equal(page2.text, "B".repeat(45_000));

        const page3 = (await getDocumentText(threadId, "doc-big", 3, env, {
          offset: page2.nextOffset ?? 0,
          limit: 5_000,
        })) as PaginatedSlice;
        assert.equal(page3.offset, 90_000);
        assert.equal(page3.limit, 5_000);
        assert.equal(page3.returnedChars, 2_000);
        assert.equal(page3.hasMore, false);
        assert.equal(page3.nextOffset, null);
        assert.equal(page3.text, "C".repeat(2_000));

        payload = { docId: "doc-small", content: "Hello world" };
        const manualSmall = (await getDocumentText(threadId, "doc-small", undefined, env, {
          offset: 6,
          limit: 5,
        })) as PaginatedSlice;
        assert.deepEqual(manualSmall, {
          docId: "doc-small",
          offset: 6,
          limit: 5,
          totalChars: 11,
          returnedChars: 5,
          hasMore: false,
          nextOffset: null,
          text: "world",
        });

        await assert.rejects(
          () => getDocumentText(threadId, "doc-small", undefined, env, { offset: -1 }),
          (err: unknown) => err instanceof ToolError && err.message.includes("offset"),
        );
        await assert.rejects(
          () => getDocumentText(threadId, "doc-small", undefined, env, { limit: 50_001 }),
          (err: unknown) => err instanceof ToolError && err.message.includes("limit"),
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("listMessages preserves small payloads and paginates large or explicit slices", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      let payload: unknown = { messages: [{ role: "assistant", content: "Short reply" }] };

      globalThis.fetch = (async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      try {
        const small = await listMessages(threadId, "ops", env);
        assert.deepEqual(small, { messages: [{ role: "assistant", content: "Short reply" }] });

        payload = {
          thread_id: threadId,
          messages: [{ role: "assistant", content: "M".repeat(48_000) }],
        };
        const expectedSerialized = JSON.stringify(payload, null, 2);
        const autoSlice = (await listMessages(threadId, "ops", env)) as PaginatedSlice;
        assert.equal("messages" in autoSlice, false);
        assert.equal(autoSlice.thread_id, threadId);
        assert.equal(autoSlice.offset, 0);
        assert.equal(autoSlice.limit, 45_000);
        assert.equal(autoSlice.totalChars, expectedSerialized.length);
        assert.equal(autoSlice.returnedChars, 45_000);
        assert.equal(autoSlice.hasMore, true);
        assert.equal(autoSlice.nextOffset, 45_000);
        assert.equal(autoSlice.text, expectedSerialized.slice(0, 45_000));

        const tail = (await listMessages(threadId, "ops", env, {
          offset: autoSlice.nextOffset ?? 0,
          limit: 10_000,
        })) as PaginatedSlice;
        assert.equal(tail.hasMore, false);
        assert.equal(tail.nextOffset, null);
        assert.equal(tail.text, expectedSerialized.slice(45_000));
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("saveDocumentText writes full UTF-8 document to disk and enforces path scope", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      const bodyText = `Demand §1 — ${"D".repeat(50_000)}`;
      let payload: unknown = { doc_id: "doc-save", body: bodyText };

      globalThis.fetch = (async () =>
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      const prevOpsHome = process.env.OPS_HOME;
      const prevToken = process.env.INHOUSE_ACCESS_TOKEN;
      process.env.OPS_HOME = env.OPS_HOME;
      process.env.INHOUSE_ACCESS_TOKEN = env.INHOUSE_ACCESS_TOKEN;

      try {
        const outPath = join(dir, "nested", "letters", "demand.md");
        const res = await saveDocumentText(threadId, "doc-save", outPath, 4, env);
        assert.deepEqual(res, {
          saved: true,
          path: normalize(outPath),
          bytes: Buffer.byteLength(bodyText, "utf8"),
          chars: bodyText.length,
          version: 4,
        });
        assert.ok(res.bytes > res.chars);
        assert.equal(readFileSync(outPath, "utf8"), bodyText);

        await assert.rejects(
          () => saveDocumentText(threadId, "doc-save", join(dir, "ops-home", "leak.txt"), 1, env),
          (err: unknown) => err instanceof ToolError && err.message.includes("ops home directory"),
        );

        const allowedRoot = join(dir, "allowed");
        const cfg = deepMerge(loadConfig(), {
          providers: { inhouse: { scope: { allowedRoots: [allowedRoot] } } },
        });
        const writeTools = toolsForTier(inhouse, "write", cfg);

        payload = { doc_id: "doc-save", text: "Scoped content" };
        const scopedTarget = join(allowedRoot, "sub", "letter.txt");
        const mcpRes = await callTool(
          inhouse,
          writeTools,
          "inhouse_document_save",
          { threadId, docId: "doc-save", outPath: scopedTarget },
          cfg,
        );
        assert.deepEqual(mcpRes, {
          saved: true,
          path: normalize(scopedTarget),
          bytes: Buffer.byteLength("Scoped content", "utf8"),
          chars: "Scoped content".length,
        });
        assert.equal(readFileSync(scopedTarget, "utf8"), "Scoped content");

        await assert.rejects(
          () =>
            callTool(
              inhouse,
              writeTools,
              "inhouse_document_save",
              { threadId, docId: "doc-save", outPath: "relative/out.txt" },
              cfg,
            ),
          (err: unknown) => err instanceof CoreToolError && /must be absolute/.test(err.message),
        );
        await assert.rejects(
          () =>
            callTool(
              inhouse,
              writeTools,
              "inhouse_document_save",
              { threadId, docId: "doc-save", outPath: `${allowedRoot}/../escape.txt` },
              cfg,
            ),
          (err: unknown) =>
            err instanceof CoreToolError && /must not contain '\.\.'/.test(err.message),
        );
        await assert.rejects(
          () =>
            callTool(
              inhouse,
              writeTools,
              "inhouse_document_save",
              { threadId, docId: "doc-save", outPath: join(dir, "outside.txt") },
              cfg,
            ),
          (err: unknown) =>
            err instanceof CoreToolError && /Scope policy:.*allowedRoots/.test(err.message),
        );
        await assert.rejects(
          () =>
            callTool(
              inhouse,
              writeTools,
              "inhouse_document_save",
              { threadId, docId: "doc-save" },
              cfg,
            ),
          (err: unknown) => err instanceof CoreToolError && /outPath is required/.test(err.message),
        );
      } finally {
        if (prevOpsHome === undefined) delete process.env.OPS_HOME;
        else process.env.OPS_HOME = prevOpsHome;
        if (prevToken === undefined) delete process.env.INHOUSE_ACCESS_TOKEN;
        else process.env.INHOUSE_ACCESS_TOKEN = prevToken;
        globalThis.fetch = origFetch;
      }
    });
  });
});

describe("replyToThread with shared WS helper", () => {
  it("falls back to list-messages when WS closes after send without ack", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origWs = globalThis.WebSocket;
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";

      class FakeWebSocket {
        private listeners = new Map<string, ((ev: { data?: string }) => void)[]>();
        constructor() {
          queueMicrotask(() => this.emit("open", {}));
        }
        addEventListener(type: string, cb: (ev: { data?: string }) => void): void {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        }
        send(): void {
          queueMicrotask(() => this.emit("close", {}));
        }
        close(): void {}
        private emit(type: string, ev: { data?: string }): void {
          for (const cb of this.listeners.get(type) ?? []) cb(ev);
        }
      }

      globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify([{ text: "Confirmed facts packet" }]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      try {
        const res = await replyToThread(threadId, "Confirmed facts packet", ["stor-1"], env);
        assert.equal(res.acknowledged, true);
        assert.equal(res.ackAction, "list-messages");
      } finally {
        globalThis.WebSocket = origWs;
        globalThis.fetch = origFetch;
      }
    });
  });

  it("acknowledges payload.type === 'message_added' immediately and surfaces 4xx errors", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      globalThis.fetch = (async () => {
        throw new Error("REST list-messages fallback should not run after WS ack");
      }) as typeof fetch;

      try {
        await withScriptedWs(
          (triggerId) => ({
            trigger_ws_message_id: triggerId,
            status_code: 200,
            payload: {
              type: "message_added",
              thread_id: threadId,
              new_messages: [],
            },
          }),
          async (setRespond) => {
            const res = await replyToThread(threadId, "Confirmed facts packet", undefined, env);
            assert.equal(res.acknowledged, true);
            assert.equal(res.ackAction, "message_added");

            setRespond((triggerId) => ({
              trigger_ws_message_id: triggerId,
              status_code: 403,
              payload: {
                type: "message_added",
                detail: "Thread access denied",
              },
            }));
            await assert.rejects(
              () => replyToThread(threadId, "Confirmed facts packet", undefined, env),
              (err: unknown) =>
                err instanceof ToolError &&
                err.message.includes("Thread access denied") &&
                err.message.includes("ops inhouse login"),
            );
          },
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("sends chat/trigger-ai-response on the same websocket after message_added and detects stalled RECONNECT threads (RPT-0053)", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origWs = globalThis.WebSocket;
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      const sentFrames: Array<{
        action: string;
        payload: Record<string, unknown>;
        trigger_ws_message_id: string;
      }> = [];

      const built = buildTriggerAiResponseFrame(
        threadId,
        "msg-user-99",
        null,
        "trg99",
        new Date("2026-12-23T03:30:00.000Z"),
      );
      assert.equal(built.action, "chat/trigger-ai-response");
      assert.equal(built.payload.thread_id, threadId);
      assert.equal(built.payload.last_message_id, "msg-user-99");
      assert.equal(built.payload.button_click_type, null);
      assert.match(
        built.payload.local_time,
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/,
      );

      let wsCount = 0;
      let triggerShouldFail = false;

      class TwoStepWebSocket {
        private listeners = new Map<string, ((ev: { data?: string }) => void)[]>();
        constructor() {
          wsCount += 1;
          queueMicrotask(() => this.emit("open", {}));
        }
        addEventListener(type: string, cb: (ev: { data?: string }) => void): void {
          const list = this.listeners.get(type) ?? [];
          list.push(cb);
          this.listeners.set(type, list);
        }
        send(raw: string): void {
          const frame = JSON.parse(raw) as {
            action: string;
            payload: Record<string, unknown>;
            trigger_ws_message_id: string;
          };
          sentFrames.push(frame);
          queueMicrotask(() => {
            if (frame.action === "chat/add-message") {
              this.emit("message", {
                data: JSON.stringify({
                  trigger_ws_message_id: frame.trigger_ws_message_id,
                  status_code: 200,
                  payload: {
                    type: "message_added",
                    thread_id: threadId,
                    new_messages: [
                      {
                        id: "msg-att-1",
                        is_user_message: false,
                        message_type: "attachment",
                        created_at: "2026-12-23T03:30:00.000Z",
                      },
                      {
                        id: "msg-user-2",
                        is_user_message: true,
                        message_type: "chat",
                        created_at: "2026-12-23T03:30:01.000Z",
                      },
                    ],
                  },
                }),
              });
            } else if (frame.action === "chat/trigger-ai-response") {
              if (triggerShouldFail) {
                this.emit("message", {
                  data: JSON.stringify({
                    trigger_ws_message_id: frame.trigger_ws_message_id,
                    status_code: 400,
                    action: "chat/trigger-ai-response",
                    payload: { error: "AttachmentsStillProcessing" },
                  }),
                });
              } else {
                this.emit("message", {
                  data: JSON.stringify({
                    trigger_ws_message_id: frame.trigger_ws_message_id,
                    status_code: 200,
                    payload: {
                      type: "message_added",
                      thread_id: threadId,
                      new_messages: [
                        {
                          id: "msg-loading-1",
                          is_user_message: false,
                          message_type: "update_loading_message",
                          trigger_id: frame.trigger_ws_message_id,
                        },
                      ],
                    },
                  }),
                });
              }
            }
          });
        }
        close(): void {}
        private emit(type: string, ev: { data?: string }): void {
          for (const cb of this.listeners.get(type) ?? []) cb(ev);
        }
      }

      globalThis.WebSocket = TwoStepWebSocket as unknown as typeof WebSocket;
      try {
        const res = await replyToThread(threadId, "Review attached offer letter", ["stor-1"], env);
        assert.equal(wsCount, 1);
        assert.equal(sentFrames.length, 2);
        assert.equal(sentFrames[0]?.action, "chat/add-message");
        assert.equal(sentFrames[1]?.action, "chat/trigger-ai-response");
        assert.equal(sentFrames[1]?.payload.thread_id, threadId);
        assert.equal(sentFrames[1]?.payload.last_message_id, "msg-user-2");
        assert.equal(sentFrames[1]?.payload.button_click_type, null);
        assert.equal(res.acknowledged, true);
        assert.equal(res.lastMessageId, "msg-user-2");
        assert.equal(res.aiTriggered, true);
        assert.equal(res.triggerResponseId, sentFrames[1]?.trigger_ws_message_id);

        triggerShouldFail = true;
        await assert.rejects(
          () => replyToThread(threadId, "Review attached offer letter", ["stor-1"], env),
          (err: unknown) =>
            err instanceof ToolError && err.message.includes("AttachmentsStillProcessing"),
        );

        // waitForThread detects stalled RECONNECT/unknown threads early instead of burning full timeout
        let polls = 0;
        globalThis.fetch = (async () => {
          polls += 1;
          return new Response(
            JSON.stringify({
              thread_id: threadId,
              ai_processing: true,
              action: "RECONNECT",
              thread_status: "unknown",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }) as typeof fetch;

        vi.useFakeTimers();
        try {
          const waitPromise = waitForThread(threadId, 35, env);
          await vi.advanceTimersByTimeAsync(6000);
          const stalled = await waitPromise;
          assert.equal(stalled.completed, false);
          assert.equal(stalled.stalled, true);
          assert.equal(stalled.action, "RECONNECT");
          assert.equal(polls, 3);
          assert.match(stalled.hint ?? "", /stalled in aiProcessing\/RECONNECT/i);
        } finally {
          vi.useRealTimers();
        }
      } finally {
        globalThis.WebSocket = origWs;
        globalThis.fetch = origFetch;
      }
    });
  });
});

describe("ops-inhouse provider thread lifecycle registration", () => {
  it("registers create/status/wait/document tools and documents the full automated pipeline", () => {
    const byName = new Map(inhouse.tools.map((t) => [t.name, t]));
    assert.equal(byName.get("inhouse_thread_create")?.tier, "write");
    assert.equal(byName.get("inhouse_thread_status")?.tier, "read");
    assert.equal(byName.get("inhouse_thread_wait")?.tier, "read");
    assert.equal(byName.get("inhouse_document_get")?.tier, "read");
    assert.equal(byName.get("inhouse_document_scan")?.tier, "read");
    assert.equal(byName.get("inhouse_document_save")?.tier, "write");

    const create = byName.get("inhouse_thread_create");
    assert.equal(
      create?.summarize?.({ title: "Demand letter" }),
      'create Inhouse thread ("Demand letter")',
    );
    assert.equal(create?.summarize?.({}), "create new Inhouse thread");

    const save = byName.get("inhouse_document_save");
    assert.equal(
      save?.summarize?.({
        threadId: "12345678-1234-1234-1234-123456789012",
        docId: "doc-9",
        outPath: "/tmp/letter.txt",
      }),
      "save Inhouse document doc-9 to /tmp/letter.txt",
    );

    const readInst = inhouse.instructions?.read ?? "";
    const writeInst = inhouse.instructions?.write ?? "";
    assert.ok(readInst.includes("inhouse_thread_wait"));
    assert.ok(readInst.includes("inhouse_document_get"));
    assert.ok(readInst.includes("inhouse_document_scan"));
    assert.ok(readInst.includes("offset"));
    assert.ok(writeInst.includes("inhouse_thread_create"));
    assert.ok(writeInst.includes("inhouse_thread_wait"));
    assert.ok(writeInst.includes("inhouse_document_save"));
    assert.equal(/Creating a brand-new chat may still need/i.test(writeInst), false);
  });
});

describe("mimeTypeForFileName and uploadFile MIME inference", () => {
  it("maps document and evidence extensions and falls back to application/octet-stream", () => {
    assert.equal(mimeTypeForFileName("notes.md"), "text/markdown");
    assert.equal(mimeTypeForFileName("SPEC.MARKDOWN"), "text/markdown");
    assert.equal(mimeTypeForFileName("facts.json"), "application/json");
    assert.equal(mimeTypeForFileName("summary.txt"), "text/plain");
    assert.equal(mimeTypeForFileName("ledger.csv"), "text/csv");
    assert.equal(mimeTypeForFileName("demand.pdf"), "application/pdf");
    assert.equal(
      mimeTypeForFileName("motion.docx"),
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    );
    assert.equal(mimeTypeForFileName("legacy.doc"), "application/msword");
    assert.equal(mimeTypeForFileName("exhibit.png"), "image/png");
    assert.equal(mimeTypeForFileName("photo.jpg"), "image/jpeg");
    assert.equal(mimeTypeForFileName("scan.JPEG"), "image/jpeg");
    assert.equal(mimeTypeForFileName("archive.bin"), "application/octet-stream");
    assert.equal(mimeTypeForFileName("README"), "application/octet-stream");
  });

  it("sends inferred Content-Type on PUT and Blob type on S3 POST, and includes MIME on rejected uploads", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const mdFile = join(dir, "facts.md");
      const jsonFile = join(dir, "evidence.json");
      const binFile = join(dir, "payload.xyz");
      writeFileSync(mdFile, "# Facts\n");
      writeFileSync(jsonFile, '{"ok":true}');
      writeFileSync(binFile, "raw");

      const origFetch = globalThis.fetch;
      let mode: "post" | "put" | "rejected" = "post";
      let seenPutContentType: string | undefined;
      let seenPostBlobType: string | undefined;

      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/api/get-presigned-upload-url")) {
          return new Response(
            JSON.stringify({
              url: "https://s3.example.test/upload",
              storage_id: "stor-mime",
              ...(mode === "post" ? { upload_fields: { key: "uploads/k", policy: "p" } } : {}),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (url === "https://s3.example.test/upload") {
          if (init?.method === "POST" && init.body instanceof FormData) {
            const fileField = init.body.get("file");
            if (fileField instanceof Blob) {
              seenPostBlobType = fileField.type;
            }
          } else if (init?.method === "PUT") {
            const headers = init.headers as Record<string, string> | undefined;
            seenPutContentType = headers?.["Content-Type"];
          }
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("/api/attachments/stor-mime/complete")) {
          if (mode === "rejected") {
            return new Response(
              JSON.stringify({ status: "rejected", error: "unsupported file type" }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(JSON.stringify({ upload_confirmed: true, status: "ready" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      try {
        await uploadFile(mdFile, undefined, env);
        assert.equal(seenPostBlobType, "text/markdown");

        mode = "put";
        await uploadFile(jsonFile, undefined, env);
        assert.equal(seenPutContentType, "application/json");

        mode = "rejected";
        await assert.rejects(
          () => uploadFile(binFile, undefined, env),
          (err: unknown) =>
            err instanceof ToolError &&
            err.message.includes("rejected") &&
            err.message.includes("payload.xyz") &&
            err.message.includes("application/octet-stream") &&
            err.message.includes("unsupported file type"),
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });
});

describe("scanDocumentText", () => {
  it("extracts placeholders, TODO markers, and drafting sections from >50k char documents without truncation", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      const filler = `${"Settled background paragraph without placeholders.\n".repeat(1200)}`;
      const docText = [
        "# Demand Letter",
        "Dear {{RECIPIENT_NAME}},",
        "Please remit [TBD] by [INSERT DATE] to [Client Name].",
        "Second reference to [TBD] and [See Exhibit A](https://example.com) and [^1].",
        "- [ ] Verified invoice attached",
        "- [x] Signed declaration",
        filler,
        "TODO: confirm wire instructions with accounting.",
        "FIXME: verify statutory interest rate; XXX: check notice period.",
        "",
        "## Drafting Notes",
        "- Confirm exact invoice balance before sending.",
        "- Attach Exhibit B PDF.",
        "",
        "### Open Questions",
        "1. Did respondent acknowledge receipt on May 3?",
        "",
        "Clarifying Questions:",
        "- Was written cure notice delivered by certified mail?",
        "",
        "## Signature",
        "Sincerely,",
        "{{SENDER_NAME}}",
      ].join("\n");
      assert.ok(docText.length > 50_000);

      let seenUrl = "";
      globalThis.fetch = (async (input: string | URL | Request) => {
        seenUrl = typeof input === "string" ? input : input.toString();
        return new Response(
          JSON.stringify({ doc_id: "doc-scan", title: "Demand Letter Draft", text: docText }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      try {
        const res = await scanDocumentText(threadId, "doc-scan", 2, env);
        assert.equal(
          seenUrl,
          `https://api.inhouse.ai/api/thread/${threadId}/document/get-text/doc-scan?version=2`,
        );
        assert.equal(res.threadId, threadId);
        assert.equal(res.docId, "doc-scan");
        assert.equal(res.version, 2);
        assert.equal(res.title, "Demand Letter Draft");
        assert.equal(res.totalChars, docText.length);
        assert.equal(res.hasUnresolvedItems, true);
        assert.equal(res.truncatedScanItems, 0);

        // 6 placeholder occurrences across 5 unique tokens; markdown links, footnotes, and checkboxes excluded
        assert.equal(res.placeholderCount, 6);
        const byToken = new Map(res.placeholders.map((p) => [p.placeholder, p]));
        assert.equal(byToken.get("[TBD]")?.count, 2);
        assert.equal(byToken.get("[TBD]")?.snippets.length, 2);
        assert.equal(byToken.get("[INSERT DATE]")?.count, 1);
        assert.equal(byToken.get("[Client Name]")?.count, 1);
        assert.equal(byToken.get("{{RECIPIENT_NAME}}")?.count, 1);
        assert.equal(byToken.get("{{SENDER_NAME}}")?.count, 1);
        assert.equal(byToken.has("[See Exhibit A]"), false);
        assert.equal(byToken.has("[^1]"), false);
        assert.equal(byToken.has("[ ]"), false);
        assert.equal(byToken.has("[x]"), false);

        assert.equal(res.todoCount, 3);
        assert.deepEqual(
          res.todos.map((t) => t.marker),
          ["TODO", "FIXME", "XXX"],
        );

        assert.equal(res.draftingNoteCount, 4);
        assert.equal(res.draftingNotes.length, 3);
        assert.equal(res.draftingNotes[0]?.heading, "## Drafting Notes");
        assert.deepEqual(
          res.draftingNotes[0]?.items.map((x) => x.text),
          ["Confirm exact invoice balance before sending.", "Attach Exhibit B PDF."],
        );
        assert.equal(res.draftingNotes[1]?.heading, "### Open Questions");
        assert.deepEqual(
          res.draftingNotes[1]?.items.map((x) => x.text),
          ["Did respondent acknowledge receipt on May 3?"],
        );
        assert.equal(res.draftingNotes[2]?.heading, "Clarifying Questions:");
        assert.deepEqual(
          res.draftingNotes[2]?.items.map((x) => x.text),
          ["Was written cure notice delivered by certified mail?"],
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  it("caps extracted items cleanly and reports zero unresolved items on clean documents", async () => {
    await withTempDir(async (dir) => {
      const { env } = makeEnv(dir);
      const origFetch = globalThis.fetch;
      const threadId = "12345678-1234-1234-1234-123456789012";
      const manyPlaceholders = Array.from({ length: 65 }, (_, idx) => `[FIELD_${idx}]`).join(" ");
      let bodyText = manyPlaceholders;

      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ text: bodyText }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      try {
        const capped = await scanDocumentText(threadId, "doc-many", undefined, env);
        assert.equal(capped.placeholderCount, 65);
        assert.equal(capped.placeholders.length, 50);
        assert.equal(capped.truncatedScanItems, 15);
        assert.equal(capped.hasUnresolvedItems, true);

        bodyText = "Final executed agreement with no unresolved items.";
        const clean = await scanDocumentText(threadId, "doc-clean", undefined, env);
        assert.equal(clean.placeholderCount, 0);
        assert.equal(clean.todoCount, 0);
        assert.equal(clean.draftingNoteCount, 0);
        assert.equal(clean.hasUnresolvedItems, false);
        assert.equal(clean.truncatedScanItems, 0);
        assert.deepEqual(clean.placeholders, []);
        assert.deepEqual(clean.todos, []);
        assert.deepEqual(clean.draftingNotes, []);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });
});
