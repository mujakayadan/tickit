import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { loadConfig, providerConfig } from "../packages/core/config.ts";
import { makeContext } from "../packages/core/mcp-server.ts";
import type { Cli } from "../packages/core/types.ts";
import google, { resolveGoogleMailAttachments } from "../plugins/ops-google/provider.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeMockCli(calls: { args: string[] }[], account = "user@example.com"): Cli {
  return (async (args: string[]) => {
    calls.push({ args });
    if (args.includes("auth") && args.includes("list")) {
      return { accounts: [{ email: account, valid: true }] };
    }
    if (args.includes("drafts") && args.includes("list")) {
      return { drafts: [{ id: "r-100", subject: "Draft 1" }] };
    }
    if (args.includes("drafts") && args.includes("get")) {
      return { id: "r-100", subject: "Draft 1", body: "Hello" };
    }
    if (args.includes("drafts") && args.includes("create")) {
      return { id: "r-101" };
    }
    if (args.includes("drafts") && args.includes("update")) {
      return { id: "r-101", updated: true };
    }
    if (args.includes("drafts") && args.includes("send")) {
      return { id: "m-200", sent: true };
    }
    return {};
  }) as Cli;
}

function runTool(
  name: string,
  args: Record<string, unknown>,
  cli: Cli,
  allowedRoots?: string[],
): Promise<unknown> {
  const toolDef = google.tools.find((t) => t.name === name);
  assert.ok(toolDef, `tool ${name} exists`);
  const cfg = loadConfig({ reload: true });
  const pcfg = providerConfig("google", cfg);
  if (allowedRoots) pcfg.scope.allowedRoots = allowedRoots;
  const ctx = makeContext(google, toolDef, cfg);
  ctx.cli = cli;
  ctx.provider = pcfg;
  return Promise.resolve(toolDef.run(args, ctx));
}

describe("ops-google Gmail draft lifecycle and attachments", () => {
  it("lists, reads, creates with attachments, updates, clears attachments, and sends drafts", async () => {
    const dir = makeTempDir("ops-google-drafts-");
    const pdfPath = join(dir, "manuscript.pdf");
    writeFileSync(pdfPath, "%PDF-1.4\n%test\n");
    const realPdf = realpathSync(pdfPath);

    try {
      const calls: { args: string[] }[] = [];
      const cli = makeMockCli(calls);

      await runTool("google_mail_draft_list", { max: 10 }, cli);
      const listCall = calls.at(-1);
      assert.ok(listCall?.args.includes("--readonly"));
      assert.ok(listCall?.args.includes("drafts"));
      assert.ok(listCall?.args.includes("list"));
      assert.ok(listCall?.args.includes("10"));

      await runTool("google_mail_draft_get", { id: "r-100" }, cli);
      const getCall = calls.at(-1);
      assert.ok(getCall?.args.includes("--readonly"));
      assert.ok(getCall?.args.includes("get"));
      assert.ok(getCall?.args.includes("r-100"));

      await runTool(
        "google_mail_draft_create",
        {
          to: ["prof@example.edu"],
          bcc: ["archive@example.com"],
          subject: "Research note",
          body: "Please find the manuscript attached.",
          replyToMessageId: "msg-42",
          attachments: [pdfPath],
        },
        cli,
        [dir],
      );
      const createCall = calls.at(-1);
      assert.ok(createCall?.args.includes("create"));
      assert.ok(createCall?.args.includes("--bcc"));
      assert.ok(createCall?.args.includes("archive@example.com"));
      assert.ok(createCall?.args.includes("--reply-to-message-id"));
      assert.ok(createCall?.args.includes("msg-42"));
      assert.ok(createCall?.args.includes("--attach"));
      assert.ok(createCall?.args.includes(realPdf));

      await runTool(
        "google_mail_draft_update",
        {
          id: "r-101",
          subject: "Research note (v2)",
          body: "Updated draft.",
          attachments: [pdfPath],
        },
        cli,
        [dir],
      );
      const updateCall = calls.at(-1);
      assert.ok(updateCall?.args.includes("update"));
      assert.ok(updateCall?.args.includes("r-101"));
      assert.ok(updateCall?.args.includes("--attach"));
      assert.ok(updateCall?.args.includes(realPdf));

      await runTool(
        "google_mail_draft_update",
        {
          id: "r-101",
          subject: "Research note (no attachment)",
          body: "Cleared.",
          clearAttachments: true,
        },
        cli,
      );
      const clearCall = calls.at(-1);
      assert.ok(clearCall?.args.includes("--clear-attachments"));

      await assert.rejects(
        () =>
          runTool(
            "google_mail_draft_update",
            {
              id: "r-101",
              subject: "Invalid",
              body: "Both flags",
              attachments: [pdfPath],
              clearAttachments: true,
            },
            cli,
          ),
        /cannot both be set/,
      );

      await runTool("google_mail_draft_send", { id: "r-101" }, cli);
      const sendCall = calls.at(-1);
      assert.ok(sendCall?.args.includes("send"));
      assert.ok(sendCall?.args.includes("r-101"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects missing files, directories, ops-home paths, and paths outside allowedRoots", () => {
    const dir = makeTempDir("ops-google-attach-");
    const home = makeTempDir("ops-google-home-");
    const prevHome = process.env.OPS_HOME;
    process.env.OPS_HOME = home;
    try {
      const secretFile = join(home, "secret.txt");
      writeFileSync(secretFile, "secret");
      const subDir = join(dir, "subdir");
      mkdirSync(subDir);
      const okFile = join(dir, "paper.pdf");
      writeFileSync(okFile, "pdf");

      assert.throws(() => resolveGoogleMailAttachments([join(dir, "missing.pdf")]), /not found/);
      assert.throws(() => resolveGoogleMailAttachments([secretFile]), /ops home directory/);
      assert.throws(() => resolveGoogleMailAttachments([subDir]), /not a file/);
      assert.throws(
        () => resolveGoogleMailAttachments([okFile], [subDir]),
        /outside providers\.google\.scope\.allowedRoots/,
      );
      assert.deepEqual(resolveGoogleMailAttachments([okFile], [dir]), [realpathSync(okFile)]);
    } finally {
      if (prevHome === undefined) delete process.env.OPS_HOME;
      else process.env.OPS_HOME = prevHome;
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("appends deterministic local HTML signature with --html-from-text, falls back to --signature, and honors signature: false", async () => {
    const home = makeTempDir("ops-google-sig-");
    const prevHome = process.env.OPS_HOME;
    process.env.OPS_HOME = home;
    try {
      const sigDir = join(home, "persona", "signatures");
      mkdirSync(sigDir, { recursive: true });
      const defaultSig = join(sigDir, "default.html");
      writeFileSync(defaultSig, "<div>Best regards,<br>Example User</div>");
      const realDefaultSig = realpathSync(defaultSig);

      const calls: { args: string[] }[] = [];
      const cli = makeMockCli(calls);

      await runTool(
        "google_mail_draft_create",
        { to: ["prof@example.edu"], subject: "With sig", body: "Hello", signature: true },
        cli,
      );
      const withSig = calls.at(-1);
      assert.ok(withSig?.args.includes("--signature-file"));
      assert.ok(withSig?.args.includes(realDefaultSig));
      assert.ok(withSig?.args.includes("--html-from-text"));

      await runTool(
        "google_mail_draft_create",
        { to: ["prof@example.edu"], subject: "No sig", body: "Hello", signature: false },
        cli,
      );
      const withoutSig = calls.at(-1);
      assert.equal(withoutSig?.args.includes("--signature-file"), false);
      assert.equal(withoutSig?.args.includes("--signature"), false);

      rmSync(defaultSig);
      await runTool(
        "google_mail_draft_update",
        { id: "r-101", subject: "Fallback", body: "Updated", signature: true },
        cli,
      );
      const fallbackCall = calls.at(-1);
      assert.ok(fallbackCall?.args.includes("--signature"));
      assert.equal(fallbackCall?.args.includes("--signature-file"), false);
    } finally {
      if (prevHome === undefined) delete process.env.OPS_HOME;
      else process.env.OPS_HOME = prevHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
