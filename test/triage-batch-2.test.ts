import assert from "node:assert/strict";
import { describe, it } from "vitest";
import awsProvider from "../plugins/ops-aws/provider.ts";
import githubProvider from "../plugins/ops-github/provider.ts";
import { waitForPrChecks } from "../scripts/wait.ts";

describe("ops-aws EC2 lifecycle tools", () => {
  it("exposes aws_ec2_key_pair_import (write), aws_ec2_run_instances (write), and aws_ec2_terminate_instances (privileged)", () => {
    const imp = awsProvider.tools.find((t) => t.name === "aws_ec2_key_pair_import");
    const run = awsProvider.tools.find((t) => t.name === "aws_ec2_run_instances");
    const term = awsProvider.tools.find((t) => t.name === "aws_ec2_terminate_instances");
    assert.equal(imp?.tier, "write");
    assert.equal(run?.tier, "write");
    assert.equal(term?.tier, "privileged");
    assert.equal(
      term?.confirm?.({ instanceIds: ["i-0123456789abcdef0"] } as never),
      "terminate:i-0123456789abcdef0",
    );
  });

  it("rejects private keys in aws_ec2_key_pair_import", async () => {
    const imp = awsProvider.tools.find((t) => t.name === "aws_ec2_key_pair_import");
    assert.ok(imp);
    await assert.rejects(
      async () =>
        imp.run(
          {
            keyName: "bad-key",
            publicKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabcdefghijklmnopqrstuvwxyz",
          } as never,
          { cli: async () => ({}), provider: { scope: {} } } as never,
        ),
      /private key/i,
    );
  });
});

describe("ops-github deploy key tools (RPT-0024)", () => {
  it("exposes github_deploy_key_list (read) and github_deploy_key_add (write) and rejects private keys", async () => {
    const list = githubProvider.tools.find((t) => t.name === "github_deploy_key_list");
    const add = githubProvider.tools.find((t) => t.name === "github_deploy_key_add");
    assert.equal(list?.tier, "read");
    assert.equal(add?.tier, "write");
    assert.ok(add);
    await assert.rejects(
      async () =>
        add.run(
          {
            repo: "acme/app",
            title: "bad",
            key: "-----BEGIN RSA PRIVATE KEY-----\nabcdefghijklmnopqrstuvwxyz",
            readOnly: true,
          } as never,
          { cli: async () => ({}), provider: { scope: {} } } as never,
        ),
      /private key/i,
    );
  });
});

describe("ops github pr-wait merge conflict detection (RPT-0026)", () => {
  it("fails fast with status=conflicting even when push-only checks passed", async () => {
    const stdout: string[] = [];
    const { exitCode, summary } = await waitForPrChecks(
      { repo: "acme/app", number: 11, timeoutSec: 30, intervalSec: 1 },
      {
        fetchPrChecks: async () => [
          { name: "Vercel", state: "SUCCESS", bucket: "pass" },
          { name: "Vercel Preview Comments", state: "SUCCESS", bucket: "pass" },
        ],
        fetchPrMergeState: async () => ({
          mergeable: "CONFLICTING",
          mergeStateStatus: "DIRTY",
        }),
        stdout: (line) => stdout.push(line),
        stderr: () => {},
        token: "",
      },
    );
    assert.equal(exitCode, 1);
    assert.equal(summary.status, "conflicting");
    assert.equal(summary.mergeable, "CONFLICTING");
    assert.ok(stdout.some((line) => line.startsWith("CONFLICT acme/app#11")));
  });
});
