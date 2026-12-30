import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
  listReports,
  publishControlReportEvent,
  REPORT_SUBMITTED_TOPIC,
  REPORT_UPDATED_TOPIC,
  submitReport,
  updateReport,
} from "../plugins/ops-control/reports.ts";
import { runWaitCommand, waitForOpenReports } from "../scripts/wait.ts";

let workDir = "";
const savedOpsHome = process.env.OPS_HOME;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), "ops-report-watch-test-"));
  process.env.OPS_HOME = workDir;
});

afterEach(() => {
  if (savedOpsHome === undefined) delete process.env.OPS_HOME;
  else process.env.OPS_HOME = savedOpsHome;
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe("event-driven control_report EventBus push & ops reports watch queue", () => {
  it("publishes control.report.submitted and control.report.updated events when reports are filed and updated", async () => {
    const published: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const publishEvent = (topic: string, payload: Record<string, unknown>) => {
      published.push({ topic, payload });
      return true;
    };

    const first = await submitReport(
      {
        type: "feature_request",
        component: "ops-github",
        title: "Return draft flag from github_pr_create",
        summary: "Include draft boolean in response.",
      },
      {
        probeHealth: async () => undefined,
        publishEvent,
      },
    );
    assert.equal(published.length, 1);
    assert.equal(published[0]?.topic, REPORT_SUBMITTED_TOPIC);
    assert.equal(published[0]?.payload.id, first.id);
    assert.equal(published[0]?.payload.duplicate, false);

    // Duplicate open report increments occurrences and still emits submitted wake event.
    await submitReport(
      {
        type: "feature_request",
        component: "ops-github",
        title: "Return draft flag from github_pr_create",
        summary: "Include draft boolean in response.",
      },
      {
        probeHealth: async () => undefined,
        publishEvent,
      },
    );
    assert.equal(published.length, 2);
    assert.equal(published[1]?.payload.duplicate, true);
    assert.equal(published[1]?.payload.occurrences, 2);

    updateReport(
      {
        id: first.id,
        status: "resolved",
        disposition: "feature_impl",
        resolutionNote: "Shipped.",
      },
      { publishEvent },
    );
    assert.equal(published.length, 3);
    assert.equal(published[2]?.topic, REPORT_UPDATED_TOPIC);
    assert.equal(published[2]?.payload.status, "resolved");
  });

  it("posts JSON events to /events via publishControlReportEvent with Bearer auth", async () => {
    const seen: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    const ok = await publishControlReportEvent(
      REPORT_SUBMITTED_TOPIC,
      { id: "RPT-0001", status: "open" },
      {
        hubOrigin: "http://127.0.0.1:47821",
        token: "tok_test_123",
        fetchImpl: async (input, init) => {
          const headers = new Headers(init?.headers);
          seen.push({
            url: String(input),
            auth: headers.get("authorization"),
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ seq: 7 }), { status: 200 });
        },
      },
    );
    assert.equal(ok, true);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, "http://127.0.0.1:47821/events");
    assert.equal(seen[0]?.auth, "Bearer tok_test_123");
    assert.equal(seen[0]?.body.topic, REPORT_SUBMITTED_TOPIC);
    assert.equal(seen[0]?.body.source, "ops-control");
  });

  it("drains pre-existing open backlog immediately without blocking", async () => {
    const oldDate = new Date(Date.now() - 60_000);
    await submitReport(
      {
        type: "bug",
        component: "ops-vercel",
        title: "Handle empty deployment list",
        summary: "Avoid throwing on empty deployments.",
      },
      { now: oldDate, probeHealth: async () => undefined },
    );

    const lines: string[] = [];
    const code = await runWaitCommand(["reports", "--debounce", "10", "--json"], {
      stdout: (l) => lines.push(l),
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(lines.join("\n")) as {
      count: number;
      reports: Array<{ id: string }>;
    };
    assert.equal(parsed.count, 1);
    assert.equal(parsed.reports[0]?.id, "RPT-0001");
  });

  it("blocks when queue is empty, wakes on hub event, and coalesces burst submissions", async () => {
    let fetchCalls = 0;
    const lines: string[] = [];

    const code = await waitForOpenReports(
      { debounceSec: 0, timeoutSec: 5 },
      {
        hubOrigin: "http://127.0.0.1:47821",
        token: "tok_test",
        disableFsWatch: true,
        stdout: (l) => lines.push(l),
        listOpenReports: () => listReports({ status: "open", limit: 100 }),
        fetchImpl: async () => {
          fetchCalls += 1;
          if (fetchCalls === 1) {
            await submitReport(
              {
                type: "feature_request",
                component: "ops-digitalocean",
                title: "Support secret updates",
                summary: "Add blind secret injection.",
              },
              { probeHealth: async () => undefined },
            );
            return new Response(
              JSON.stringify({
                matched: true,
                lastSeq: 1,
                event: { seq: 1, topic: REPORT_SUBMITTED_TOPIC },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ matched: false, lastSeq: 1 }), { status: 200 });
        },
      },
    );

    assert.equal(code, 0);
    assert.equal(fetchCalls, 1);
    assert.ok(lines.join("\n").includes("OPEN_REPORTS 1"));
    assert.ok(lines.join("\n").includes("RPT-0001"));
  });

  it("returns exit code 124 on explicit timeout when queue stays empty", async () => {
    let now = 1_000;
    const lines: string[] = [];
    const code = await waitForOpenReports(
      { debounceSec: 0, timeoutSec: 2, json: true },
      {
        token: "",
        disableFsWatch: true,
        nowMs: () => now,
        sleepMs: async (ms) => {
          now += ms;
        },
        stdout: (l) => lines.push(l),
      },
    );
    assert.equal(code, 124);
    const parsed = JSON.parse(lines.join("\n")) as { matched: boolean; count: number };
    assert.equal(parsed.matched, false);
    assert.equal(parsed.count, 0);
  });
});
