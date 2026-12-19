import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  cancelHandoff,
  createHandoff,
  getHandoff,
  listHandoffs,
  meshStatus,
  replyHandoff,
  workspaceHandoffDigest,
} from "../plugins/ops-mesh/store.ts";

let tempHome = "";

beforeEach(() => {
  tempHome = mkdtempSync(join(tmpdir(), "ops-mesh-test-"));
});

afterEach(() => {
  rmSync(tempHome, { recursive: true, force: true });
});

describe("ops-mesh cross-agent handoffs", () => {
  it("queues a handoff, surfaces workspace sessionStart digest, and records a reply", async () => {
    const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      if (String(url).endsWith("/events")) {
        const body = JSON.parse(String(init?.body)) as {
          topic: string;
          payload: Record<string, unknown>;
        };
        published.push(body);
        return Response.json({ seq: published.length });
      }
      return new Response("not found", { status: 404 });
    };

    const created = await createHandoff(
      {
        target: "demo-backend",
        title: "Populate public portfolio sections",
        prompt: "GET /api/v1/public/portfolio/content returns empty sections.",
        fromProject: "demo-frontend",
        mode: "queue",
      },
      { home: tempHome, env: {}, fetchImpl },
    );

    assert.equal(created.handoff.id, "HND-0001");
    assert.equal(created.handoff.dispatchMode, "queue");
    assert.equal(created.watchCommand, "ops wait event --topic mesh.reply.HND-0001");

    const digest = workspaceHandoffDigest("/code/demo-backend", tempHome);
    assert.ok(digest?.includes("HND-0001"));
    assert.ok(digest?.includes("Populate public portfolio sections"));
    assert.equal(workspaceHandoffDigest("/code/unrelated-app", tempHome), undefined);

    const replied = await replyHandoff(
      {
        id: "HND-0001",
        outcome: "completed",
        summary: "Fixed serializer and verified all sections return populated records.",
        prUrl: "https://github.com/example/demo-backend/pull/42",
      },
      { home: tempHome, env: {}, fetchImpl },
    );

    assert.equal(replied.handoff.status, "replied");
    assert.equal(replied.handoff.reply?.outcome, "completed");
    assert.equal(
      getHandoff("HND-0001", tempHome).handoff.reply?.prUrl,
      "https://github.com/example/demo-backend/pull/42",
    );
    assert.equal(workspaceHandoffDigest("/code/demo-backend", tempHome), undefined);
  });

  it("spawns a native Antigravity conversation when ConversationService env is present without leaking CSRF", async () => {
    const calls: Array<{ url: string; csrf: string | null; body: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.includes("/ListConversations")) {
        return Response.json({
          conversations: [{ projectId: "proj-backend-123", title: "demo-backend work" }],
        });
      }
      if (urlStr.includes("/CreateConversation")) {
        const headers = new Headers(init?.headers);
        calls.push({
          url: urlStr,
          csrf: headers.get("x-antigravity-csrf-token"),
          body: JSON.parse(String(init?.body)) as Record<string, unknown>,
        });
        return Response.json({ conversation: { conversationId: "conv-peer-999" } });
      }
      return Response.json({ ok: true });
    };

    const res = await createHandoff(
      {
        target: "demo-backend",
        title: "Fix API endpoint",
        prompt: "GET /api/v1/items returns 500 on empty query.",
        mode: "auto",
      },
      {
        home: tempHome,
        env: {
          ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:41234",
          ANTIGRAVITY_CSRF_TOKEN: "secret-csrf-token-xyz",
        },
        fetchImpl,
      },
    );

    assert.equal(res.handoff.dispatchMode, "antigravity");
    assert.equal(res.handoff.spawnedConversationId, "conv-peer-999");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.csrf, "secret-csrf-token-xyz");
    assert.equal(calls[0]?.body.projectId, "proj-backend-123");
    assert.ok(!JSON.stringify(res).includes("secret-csrf-token-xyz"));
  });

  it("supports cancelling handoffs and reporting mesh status counts", async () => {
    await createHandoff(
      {
        target: "svc-a",
        title: "Task A",
        prompt: "Investigate slow query in svc-a.",
        mode: "queue",
      },
      { home: tempHome, env: {} },
    );
    cancelHandoff({ id: "HND-0001", reason: "Resolved locally" }, { home: tempHome });

    const active = listHandoffs({ status: "active" }, tempHome);
    assert.equal(active.count, 0);
    const status = meshStatus(tempHome, {});
    assert.equal((status.counts as { cancelled: number }).cancelled, 1);
  });
});
