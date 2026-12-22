import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, it } from "vitest";
import { loadConfig } from "../packages/core/config.ts";
import { callTool, toolsForTier } from "../packages/core/mcp-server.ts";
import { evaluateShell } from "../packages/core/policy.ts";
import { ToolError } from "../packages/core/schema-helpers.ts";
import type { Cli, ProviderConfig, Tool, ToolContext } from "../packages/core/types.ts";
import aws, {
  attachFunctionToDistributionConfig,
  CLOUDFRONT_FUNCTION_MAX_BYTES,
  CLOUDFRONT_INVALIDATION_MAX_PATHS,
  type CloudFrontDistributionConfig,
  validateCloudFrontFunctionCode,
  validateInvalidationPaths,
} from "../plugins/ops-aws/provider.ts";

const DIST_ID = "E1234567890ABC";
const FN_NAME = "spa-url-rewrite";
const FN_ARN = `arn:aws:cloudfront::123456789012:function/${FN_NAME}`;
const OTHER_FN_ARN = "arn:aws:cloudfront::123456789012:function/security-headers";
const SAMPLE_CODE = "function handler(event) { return event.request; }\n";

function getTool(name: string): Tool {
  const found = aws.tools.find((t) => t.name === name);
  assert.ok(found, `expected tool ${name}`);
  return found;
}

function makeCtx(cliImpl: (args: string[]) => Promise<unknown>): ToolContext {
  const provider: ProviderConfig = {
    allowPrivileged: false,
    credentials: { read: { env: {}, args: [] }, write: { env: {}, args: [] } },
    scope: {},
  };
  return {
    tier: "write",
    cfg: loadConfig(),
    provider,
    cli: cliImpl as unknown as Cli,
  };
}

function baseDistConfig(
  overrides: Partial<CloudFrontDistributionConfig> = {},
): CloudFrontDistributionConfig {
  return {
    CallerReference: "ref-1",
    Comment: "web frontend",
    Enabled: true,
    DefaultRootObject: "index.html",
    Aliases: { Quantity: 1, Items: ["app.example.com"] },
    Origins: {
      Quantity: 1,
      Items: [
        {
          Id: "s3-origin",
          DomainName: "bucket.s3.amazonaws.com",
          CustomHeaders: {
            Quantity: 1,
            Items: [{ HeaderName: "X-Origin-Verify", HeaderValue: "secret-header-value" }],
          },
        },
      ],
    },
    DefaultCacheBehavior: {
      TargetOriginId: "s3-origin",
      ViewerProtocolPolicy: "redirect-to-https",
      FunctionAssociations: { Quantity: 0 },
      LambdaFunctionAssociations: { Quantity: 0 },
    },
    ...overrides,
  };
}

describe("ops-aws CloudFront catalog and read tools (RPT-0040)", () => {
  it("exposes CloudFront read tools on ops-aws-read and write tools on ops-aws-write", () => {
    const readNames = new Set(toolsForTier(aws, "read", loadConfig()).map((t) => t.name));
    const writeNames = new Set(toolsForTier(aws, "write", loadConfig()).map((t) => t.name));

    assert.ok(readNames.has("aws_cloudfront_distributions"));
    assert.ok(readNames.has("aws_cloudfront_functions"));
    assert.ok(!readNames.has("aws_cloudfront_function_upsert"));
    assert.ok(!readNames.has("aws_cloudfront_invalidation_create"));

    assert.ok(writeNames.has("aws_cloudfront_function_upsert"));
    assert.ok(writeNames.has("aws_cloudfront_function_publish"));
    assert.ok(writeNames.has("aws_cloudfront_function_attach"));
    assert.ok(writeNames.has("aws_cloudfront_invalidation_create"));
  });

  it("lists distributions and inspects one distribution without exposing origin custom headers", async () => {
    const tool = getTool("aws_cloudfront_distributions");
    const calls: string[][] = [];
    const ctx = makeCtx(async (args) => {
      calls.push(args);
      if (args[1] === "list-distributions") {
        return {
          DistributionList: {
            Items: [
              {
                Id: DIST_ID,
                ARN: `arn:aws:cloudfront::123456789012:distribution/${DIST_ID}`,
                DomainName: "d111111abcdef8.cloudfront.net",
                Status: "Deployed",
                Enabled: true,
                Comment: "web frontend",
                LastModifiedTime: "2026-01-01T00:00:00Z",
                Aliases: { Quantity: 1, Items: ["app.example.com"] },
                DefaultCacheBehavior: {
                  FunctionAssociations: {
                    Quantity: 1,
                    Items: [{ FunctionARN: FN_ARN, EventType: "viewer-request" }],
                  },
                },
              },
            ],
          },
        };
      }
      if (args[1] === "get-distribution-config") {
        return { ETag: "ETAG-DIST-1", DistributionConfig: baseDistConfig() };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });

    const list = (await tool.run({}, ctx)) as Array<Record<string, unknown>>;
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, DIST_ID);
    assert.deepEqual(list[0]?.aliases, ["app.example.com"]);
    assert.deepEqual(calls[0], ["cloudfront", "list-distributions"]);

    const single = (await tool.run({ distributionId: DIST_ID }, ctx)) as Record<string, unknown>;
    assert.equal(single.id, DIST_ID);
    assert.equal(single.etag, "ETAG-DIST-1");
    assert.equal(JSON.stringify(single).includes("secret-header-value"), false);
    assert.deepEqual(calls[1], ["cloudfront", "get-distribution-config", "--id", DIST_ID]);
  });

  it("lists and describes CloudFront Functions with optional stage filter", async () => {
    const tool = getTool("aws_cloudfront_functions");
    const calls: string[][] = [];
    const ctx = makeCtx(async (args) => {
      calls.push(args);
      if (args[1] === "list-functions") {
        return {
          FunctionList: {
            Items: [
              {
                Name: FN_NAME,
                Status: "DEPLOYED",
                FunctionConfig: { Comment: "rewrite", Runtime: "cloudfront-js-2.0" },
                FunctionMetadata: { FunctionARN: FN_ARN, Stage: "LIVE" },
              },
            ],
          },
        };
      }
      if (args[1] === "describe-function") {
        return {
          ETag: "ETAG-FN-1",
          FunctionSummary: {
            Name: FN_NAME,
            Status: "UNPUBLISHED",
            FunctionConfig: { Comment: "rewrite", Runtime: "cloudfront-js-2.0" },
            FunctionMetadata: { FunctionARN: FN_ARN, Stage: "DEVELOPMENT" },
          },
        };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });

    const listed = (await tool.run({ stage: "LIVE" }, ctx)) as Array<Record<string, unknown>>;
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.arn, FN_ARN);
    assert.deepEqual(calls[0], ["cloudfront", "list-functions", "--stage", "LIVE"]);

    const described = (await tool.run({ name: FN_NAME, stage: "DEVELOPMENT" }, ctx)) as Record<
      string,
      unknown
    >;
    assert.equal(described.etag, "ETAG-FN-1");
    assert.equal(described.stage, "DEVELOPMENT");
    assert.deepEqual(calls[1], [
      "cloudfront",
      "describe-function",
      "--name",
      FN_NAME,
      "--stage",
      "DEVELOPMENT",
    ]);
  });
});

describe("ops-aws aws_cloudfront_function_upsert (RPT-0040)", () => {
  it("creates and publishes a new CloudFront Function using a temporary fileb:// code file", async () => {
    const tool = getTool("aws_cloudfront_function_upsert");
    const calls: string[][] = [];
    let capturedCodePath = "";
    let capturedCodeContents = "";

    const ctx = makeCtx(async (args) => {
      calls.push(args);
      if (args[1] === "describe-function") {
        throw new ToolError(
          "aws exited with code 254: An error occurred (NoSuchFunctionExists) when calling the DescribeFunction operation",
        );
      }
      if (args[1] === "create-function") {
        const codeArg = args[args.indexOf("--function-code") + 1] ?? "";
        assert.ok(codeArg.startsWith("fileb://"), `expected fileb:// arg, got ${codeArg}`);
        capturedCodePath = codeArg.slice("fileb://".length);
        capturedCodeContents = readFileSync(capturedCodePath, "utf8");
        return {
          ETag: "ETAG-NEW-1",
          FunctionSummary: {
            Name: FN_NAME,
            Status: "UNPUBLISHED",
            FunctionConfig: { Comment: "SPA rewrite", Runtime: "cloudfront-js-2.0" },
            FunctionMetadata: { FunctionARN: FN_ARN, Stage: "DEVELOPMENT" },
          },
        };
      }
      if (args[1] === "publish-function") {
        return {
          FunctionSummary: {
            Name: FN_NAME,
            Status: "DEPLOYED",
            FunctionConfig: { Comment: "SPA rewrite", Runtime: "cloudfront-js-2.0" },
            FunctionMetadata: { FunctionARN: FN_ARN, Stage: "LIVE" },
          },
        };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });

    const out = (await tool.run(
      {
        name: FN_NAME,
        code: SAMPLE_CODE,
        runtime: "cloudfront-js-2.0",
        comment: "SPA rewrite",
        publish: true,
        confirm: `upsert:${FN_NAME}`,
      },
      ctx,
    )) as Record<string, unknown>;

    assert.equal(out.action, "created");
    assert.equal(out.arn, FN_ARN);
    assert.equal(out.stage, "LIVE");
    assert.equal(out.published, true);
    assert.equal(out.etag, "ETAG-NEW-1");
    assert.equal(out.codeBytes, Buffer.byteLength(SAMPLE_CODE, "utf8"));
    assert.equal(capturedCodeContents, SAMPLE_CODE);
    assert.equal(existsSync(capturedCodePath), false, "temp code file must be cleaned up");

    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], [
      "cloudfront",
      "describe-function",
      "--name",
      FN_NAME,
      "--stage",
      "DEVELOPMENT",
    ]);
    assert.equal(calls[1]?.[1], "create-function");
    assert.deepEqual(calls[2], [
      "cloudfront",
      "publish-function",
      "--name",
      FN_NAME,
      "--if-match",
      "ETAG-NEW-1",
    ]);
  });

  it("updates an existing function with ETag guard, preserves comment/KVS, and supports publish=false", async () => {
    const tool = getTool("aws_cloudfront_function_upsert");
    const calls: string[][] = [];
    const kvs = {
      Quantity: 1,
      Items: [{ KeyValueStoreARN: "arn:aws:cloudfront::123456789012:key-value-store/kvs-1" }],
    };

    const ctx = makeCtx(async (args) => {
      calls.push(args);
      if (args[1] === "describe-function") {
        return {
          ETag: "ETAG-OLD-1",
          FunctionSummary: {
            Name: FN_NAME,
            Status: "DEPLOYED",
            FunctionConfig: {
              Comment: "existing comment",
              Runtime: "cloudfront-js-2.0",
              KeyValueStoreAssociations: kvs,
            },
            FunctionMetadata: { FunctionARN: FN_ARN, Stage: "DEVELOPMENT" },
          },
        };
      }
      if (args[1] === "update-function") {
        const cfg = JSON.parse(args[args.indexOf("--function-config") + 1] ?? "{}") as Record<
          string,
          unknown
        >;
        assert.equal(cfg.Comment, "existing comment");
        assert.deepEqual(cfg.KeyValueStoreAssociations, kvs);
        return {
          ETag: "ETAG-UPDATED-2",
          FunctionSummary: {
            Name: FN_NAME,
            Status: "UNPUBLISHED",
            FunctionConfig: { Comment: "existing comment", Runtime: "cloudfront-js-2.0" },
            FunctionMetadata: { FunctionARN: FN_ARN, Stage: "DEVELOPMENT" },
          },
        };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });

    const out = (await tool.run(
      {
        name: FN_NAME,
        code: SAMPLE_CODE,
        runtime: "cloudfront-js-2.0",
        publish: false,
        ifMatch: "ETAG-OLD-1",
        confirm: `upsert:${FN_NAME}`,
      },
      ctx,
    )) as Record<string, unknown>;

    assert.equal(out.action, "updated");
    assert.equal(out.stage, "DEVELOPMENT");
    assert.equal(out.published, false);
    assert.equal(out.etag, "ETAG-UPDATED-2");
    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.[1], "update-function");
    assert.equal(calls[1]?.[calls[1].indexOf("--if-match") + 1], "ETAG-OLD-1");
  });

  it("rejects ETag mismatch, ifMatch on missing function, non-404 describe errors, and wrong confirm", async () => {
    const tool = getTool("aws_cloudfront_function_upsert");
    let cliCalled = false;

    await assert.rejects(
      async () =>
        tool.run(
          {
            name: FN_NAME,
            code: SAMPLE_CODE,
            runtime: "cloudfront-js-2.0",
            publish: true,
            confirm: "wrong",
          },
          makeCtx(async () => {
            cliCalled = true;
            return {};
          }),
        ),
      /Confirmation mismatch/,
    );
    assert.equal(cliCalled, false);

    // ETag mismatch must abort before update-function
    const mismatchCalls: string[][] = [];
    await assert.rejects(
      async () =>
        tool.run(
          {
            name: FN_NAME,
            code: SAMPLE_CODE,
            runtime: "cloudfront-js-2.0",
            publish: true,
            ifMatch: "ETAG-STALE",
            confirm: `upsert:${FN_NAME}`,
          },
          makeCtx(async (args) => {
            mismatchCalls.push(args);
            return { ETag: "ETAG-LIVE", FunctionSummary: { Name: FN_NAME } };
          }),
        ),
      /ETag mismatch/,
    );
    assert.equal(mismatchCalls.length, 1);

    // ifMatch on nonexistent function must abort before create-function
    const missingCalls: string[][] = [];
    await assert.rejects(
      async () =>
        tool.run(
          {
            name: FN_NAME,
            code: SAMPLE_CODE,
            runtime: "cloudfront-js-2.0",
            publish: true,
            ifMatch: "ETAG-EXPECTED",
            confirm: `upsert:${FN_NAME}`,
          },
          makeCtx(async (args) => {
            missingCalls.push(args);
            throw new ToolError("NoSuchFunctionExists");
          }),
        ),
      /does not exist/,
    );
    assert.equal(missingCalls.length, 1);

    // AccessDenied from describe-function must not fall through to create-function
    const deniedCalls: string[][] = [];
    await assert.rejects(
      async () =>
        tool.run(
          {
            name: FN_NAME,
            code: SAMPLE_CODE,
            runtime: "cloudfront-js-2.0",
            publish: true,
            confirm: `upsert:${FN_NAME}`,
          },
          makeCtx(async (args) => {
            deniedCalls.push(args);
            throw new ToolError("AccessDeniedException: not authorized");
          }),
        ),
      /AccessDeniedException/,
    );
    assert.equal(deniedCalls.length, 1);
  });

  it("enforces 10 KiB UTF-8 code cap, rejects empty code, and rejects invalid function names", async () => {
    assert.throws(() => validateCloudFrontFunctionCode("   \n\t "), /must not be empty/);
    assert.throws(
      () => validateCloudFrontFunctionCode("a".repeat(CLOUDFRONT_FUNCTION_MAX_BYTES + 1)),
      /exceeding the 10240-byte/,
    );
    // Multi-byte UTF-8: 4,000 characters (<= 10240 length) but 12,000 bytes (> 10 KiB)
    const multiByte = "€".repeat(4000);
    assert.ok(multiByte.length < CLOUDFRONT_FUNCTION_MAX_BYTES);
    assert.ok(Buffer.byteLength(multiByte, "utf8") > CLOUDFRONT_FUNCTION_MAX_BYTES);
    assert.throws(() => validateCloudFrontFunctionCode(multiByte), /exceeding the 10240-byte/);

    const writeTools = toolsForTier(aws, "write", loadConfig());
    await assert.rejects(
      () =>
        callTool(
          aws,
          writeTools,
          "aws_cloudfront_function_upsert",
          {
            name: "bad name!",
            code: SAMPLE_CODE,
            confirm: "upsert:bad name!",
          },
          loadConfig(),
        ),
      /invalid format/,
    );
    await assert.rejects(
      () =>
        callTool(
          aws,
          writeTools,
          "aws_cloudfront_function_upsert",
          {
            name: FN_NAME,
            code: "x".repeat(CLOUDFRONT_FUNCTION_MAX_BYTES + 1),
            confirm: `upsert:${FN_NAME}`,
          },
          loadConfig(),
        ),
      /too long/,
    );
    await assert.rejects(
      () =>
        callTool(
          aws,
          writeTools,
          "aws_cloudfront_function_upsert",
          {
            name: FN_NAME,
            code: multiByte,
            confirm: `upsert:${FN_NAME}`,
          },
          loadConfig(),
        ),
      /exceeding the 10240-byte/,
    );
  });
});

describe("ops-aws aws_cloudfront_function_publish (RPT-0040)", () => {
  it("publishes DEVELOPMENT to LIVE with ETag verification and rejects mismatch or bad confirm", async () => {
    const tool = getTool("aws_cloudfront_function_publish");
    const calls: string[][] = [];
    const ctx = makeCtx(async (args) => {
      calls.push(args);
      if (args[1] === "describe-function") {
        return { ETag: "ETAG-DEV-5", FunctionSummary: { Name: FN_NAME } };
      }
      if (args[1] === "publish-function") {
        return {
          FunctionSummary: {
            Name: FN_NAME,
            Status: "DEPLOYED",
            FunctionConfig: { Comment: "", Runtime: "cloudfront-js-2.0" },
            FunctionMetadata: { FunctionARN: FN_ARN, Stage: "LIVE" },
          },
        };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });

    const out = (await tool.run(
      { name: FN_NAME, ifMatch: "ETAG-DEV-5", confirm: `publish:${FN_NAME}` },
      ctx,
    )) as Record<string, unknown>;
    assert.equal(out.stage, "LIVE");
    assert.equal(out.etag, "ETAG-DEV-5");
    assert.deepEqual(calls[1], [
      "cloudfront",
      "publish-function",
      "--name",
      FN_NAME,
      "--if-match",
      "ETAG-DEV-5",
    ]);

    await assert.rejects(
      async () => tool.run({ name: FN_NAME, confirm: "wrong" }, ctx),
      /Confirmation mismatch/,
    );
    await assert.rejects(
      async () =>
        tool.run({ name: FN_NAME, ifMatch: "ETAG-STALE", confirm: `publish:${FN_NAME}` }, ctx),
      /ETag mismatch/,
    );
  });
});

describe("ops-aws aws_cloudfront_function_attach (RPT-0040)", () => {
  it("performs ETag-guarded read-modify-write preserving unrelated config and sibling event types", async () => {
    const tool = getTool("aws_cloudfront_function_attach");
    const calls: string[][] = [];
    let capturedConfigPath = "";
    let writtenConfig: CloudFrontDistributionConfig | undefined;

    const initialConfig = baseDistConfig({
      DefaultCacheBehavior: {
        TargetOriginId: "s3-origin",
        ViewerProtocolPolicy: "redirect-to-https",
        FunctionAssociations: {
          Quantity: 1,
          Items: [{ FunctionARN: OTHER_FN_ARN, EventType: "viewer-response" }],
        },
        LambdaFunctionAssociations: { Quantity: 0 },
      },
    });

    const ctx = makeCtx(async (args) => {
      calls.push(args);
      if (args[1] === "get-distribution-config") {
        return { ETag: "ETAG-DIST-1", DistributionConfig: initialConfig };
      }
      if (args[1] === "update-distribution") {
        const cfgArg = args[args.indexOf("--distribution-config") + 1] ?? "";
        assert.ok(cfgArg.startsWith("file://"), `expected file:// arg, got ${cfgArg}`);
        capturedConfigPath = cfgArg.slice("file://".length);
        writtenConfig = JSON.parse(
          readFileSync(capturedConfigPath, "utf8"),
        ) as CloudFrontDistributionConfig;
        return {
          ETag: "ETAG-DIST-2",
          Distribution: {
            Id: DIST_ID,
            Status: "InProgress",
            DomainName: "d111111abcdef8.cloudfront.net",
          },
        };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    });

    const out = (await tool.run(
      {
        distributionId: DIST_ID,
        functionArn: FN_ARN,
        eventType: "viewer-request",
        ifMatch: "ETAG-DIST-1",
        confirm: `attach:${DIST_ID}:viewer-request`,
      },
      ctx,
    )) as Record<string, unknown>;

    assert.equal(out.changed, true);
    assert.equal(out.previousFunctionArn, null);
    assert.equal(out.etag, "ETAG-DIST-2");
    assert.equal(out.status, "InProgress");
    assert.deepEqual(out.functionAssociations, [
      { FunctionARN: OTHER_FN_ARN, EventType: "viewer-response" },
      { FunctionARN: FN_ARN, EventType: "viewer-request" },
    ]);
    assert.equal(existsSync(capturedConfigPath), false, "temp config file must be cleaned up");
    assert.equal(writtenConfig?.Comment, "web frontend");
    assert.equal(writtenConfig?.DefaultCacheBehavior?.FunctionAssociations?.Quantity, 2);
    assert.equal(calls[1]?.[calls[1].indexOf("--if-match") + 1], "ETAG-DIST-1");
  });

  it("replaces an existing same-event association and skips update-distribution when already attached", async () => {
    const replaced = attachFunctionToDistributionConfig(
      baseDistConfig({
        DefaultCacheBehavior: {
          TargetOriginId: "s3-origin",
          FunctionAssociations: {
            Quantity: 1,
            Items: [{ FunctionARN: OTHER_FN_ARN, EventType: "viewer-request" }],
          },
        },
      }),
      FN_ARN,
      "viewer-request",
    );
    assert.equal(replaced.changed, true);
    assert.equal(replaced.previousFunctionArn, OTHER_FN_ARN);
    assert.deepEqual(replaced.functionAssociations, [
      { FunctionARN: FN_ARN, EventType: "viewer-request" },
    ]);

    const tool = getTool("aws_cloudfront_function_attach");
    const calls: string[][] = [];
    const ctx = makeCtx(async (args) => {
      calls.push(args);
      if (args[1] === "get-distribution-config") {
        return {
          ETag: "ETAG-SAME",
          DistributionConfig: baseDistConfig({
            DefaultCacheBehavior: {
              TargetOriginId: "s3-origin",
              FunctionAssociations: {
                Quantity: 1,
                Items: [{ FunctionARN: FN_ARN, EventType: "viewer-request" }],
              },
            },
          }),
        };
      }
      throw new Error("update-distribution should not be called when unchanged");
    });

    const noop = (await tool.run(
      {
        distributionId: DIST_ID,
        functionArn: FN_ARN,
        eventType: "viewer-request",
        confirm: `attach:${DIST_ID}:viewer-request`,
      },
      ctx,
    )) as Record<string, unknown>;
    assert.equal(noop.changed, false);
    assert.equal(noop.previousFunctionArn, FN_ARN);
    assert.equal(calls.length, 1);
  });

  it("rejects confirm mismatch, ETag mismatch, Lambda@Edge conflict, and invalid inputs", async () => {
    const tool = getTool("aws_cloudfront_function_attach");
    let called = false;
    await assert.rejects(
      async () =>
        tool.run(
          {
            distributionId: DIST_ID,
            functionArn: FN_ARN,
            eventType: "viewer-request",
            confirm: "wrong",
          },
          makeCtx(async () => {
            called = true;
            return {};
          }),
        ),
      /Confirmation mismatch/,
    );
    assert.equal(called, false);

    // ETag mismatch must fail before update-distribution
    await assert.rejects(
      async () =>
        tool.run(
          {
            distributionId: DIST_ID,
            functionArn: FN_ARN,
            eventType: "viewer-request",
            ifMatch: "ETAG-OLD",
            confirm: `attach:${DIST_ID}:viewer-request`,
          },
          makeCtx(async () => ({ ETag: "ETAG-CURRENT", DistributionConfig: baseDistConfig() })),
        ),
      /ETag mismatch/,
    );

    // Lambda@Edge conflict on the same eventType
    assert.throws(
      () =>
        attachFunctionToDistributionConfig(
          baseDistConfig({
            DefaultCacheBehavior: {
              TargetOriginId: "s3-origin",
              LambdaFunctionAssociations: {
                Quantity: 1,
                Items: [
                  {
                    LambdaFunctionARN: "arn:aws:lambda:us-east-1:123456789012:function:edge:1",
                    EventType: "viewer-request",
                  },
                ],
              },
            },
          }),
          FN_ARN,
          "viewer-request",
        ),
      /Lambda@Edge/,
    );

    const writeTools = toolsForTier(aws, "write", loadConfig());
    await assert.rejects(
      () =>
        callTool(
          aws,
          writeTools,
          "aws_cloudfront_function_attach",
          {
            distributionId: "bad-dist",
            functionArn: FN_ARN,
            eventType: "viewer-request",
            confirm: "attach:bad-dist:viewer-request",
          },
          loadConfig(),
        ),
      /invalid format/,
    );
    await assert.rejects(
      () =>
        callTool(
          aws,
          writeTools,
          "aws_cloudfront_function_attach",
          {
            distributionId: DIST_ID,
            functionArn: "arn:aws:lambda:us-east-1:123456789012:function:wrong",
            eventType: "viewer-request",
            confirm: `attach:${DIST_ID}:viewer-request`,
          },
          loadConfig(),
        ),
      /invalid format/,
    );
  });
});

describe("ops-aws aws_cloudfront_invalidation_create (RPT-0040)", () => {
  it("creates an invalidation with deduplicated paths and returns invalidation ID & status", async () => {
    const tool = getTool("aws_cloudfront_invalidation_create");
    const calls: string[][] = [];
    const ctx = makeCtx(async (args) => {
      calls.push(args);
      return {
        Location: `https://cloudfront.amazonaws.com/2020-05-31/distribution/${DIST_ID}/invalidation/I1234567890`,
        Invalidation: {
          Id: "I1234567890",
          Status: "InProgress",
          CreateTime: "2026-01-01T12:00:00Z",
        },
      };
    });

    const out = (await tool.run(
      {
        distributionId: DIST_ID,
        paths: ["/index.html", "/assets/*", "/index.html"],
        callerReference: "deploy-2026-01-01",
        confirm: `invalidate:${DIST_ID}`,
      },
      ctx,
    )) as Record<string, unknown>;

    assert.equal(out.distributionId, DIST_ID);
    assert.equal(out.invalidationId, "I1234567890");
    assert.equal(out.status, "InProgress");
    assert.equal(out.callerReference, "deploy-2026-01-01");
    assert.deepEqual(out.paths, ["/index.html", "/assets/*"]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.[0], "cloudfront");
    assert.equal(calls[0]?.[1], "create-invalidation");
    assert.equal(calls[0]?.[calls[0].indexOf("--distribution-id") + 1], DIST_ID);
    const batch = JSON.parse(calls[0]?.[calls[0].indexOf("--invalidation-batch") + 1] ?? "{}") as {
      Paths: { Quantity: number; Items: string[] };
      CallerReference: string;
    };
    assert.equal(batch.Paths.Quantity, 2);
    assert.deepEqual(batch.Paths.Items, ["/index.html", "/assets/*"]);
    assert.equal(batch.CallerReference, "deploy-2026-01-01");
  });

  it("rejects confirm mismatch, invalid distribution IDs, and invalid/oversized path lists", async () => {
    const tool = getTool("aws_cloudfront_invalidation_create");
    let called = false;
    await assert.rejects(
      async () =>
        tool.run(
          { distributionId: DIST_ID, paths: ["/*"], confirm: "wrong" },
          makeCtx(async () => {
            called = true;
            return {};
          }),
        ),
      /Confirmation mismatch/,
    );
    assert.equal(called, false);

    assert.throws(() => validateInvalidationPaths([]), /at least one/);
    assert.throws(
      () =>
        validateInvalidationPaths(
          Array.from({ length: CLOUDFRONT_INVALIDATION_MAX_PATHS + 1 }, (_, i) => `/p/${i}`),
        ),
      /Too many invalidation paths/,
    );
    assert.throws(() => validateInvalidationPaths(["index.html"]), /must start with "\/"/);
    assert.throws(() => validateInvalidationPaths(["/a /b"]), /must not contain whitespace/);
    assert.throws(() => validateInvalidationPaths(["/a\u0000b"]), /control characters/);
    assert.throws(() => validateInvalidationPaths(["/a/*/b"]), /only use "\*" wildcard at the end/);
    assert.throws(() => validateInvalidationPaths(["/a**"]), /only use "\*" wildcard at the end/);

    const writeTools = toolsForTier(aws, "write", loadConfig());
    await assert.rejects(
      () =>
        callTool(
          aws,
          writeTools,
          "aws_cloudfront_invalidation_create",
          {
            distributionId: "lowercase1234",
            paths: ["/*"],
            confirm: "invalidate:lowercase1234",
          },
          loadConfig(),
        ),
      /invalid format/,
    );
    await assert.rejects(
      () =>
        callTool(
          aws,
          writeTools,
          "aws_cloudfront_invalidation_create",
          {
            distributionId: DIST_ID,
            paths: Array.from(
              { length: CLOUDFRONT_INVALIDATION_MAX_PATHS + 1 },
              (_, i) => `/p/${i}`,
            ),
            confirm: `invalidate:${DIST_ID}`,
          },
          loadConfig(),
        ),
      /at most 50/,
    );
  });
});

describe("ops-aws CloudFront shell guardrails", () => {
  it("asks on CloudFront mutations and allows CloudFront reads", () => {
    const rules = aws.shellRules ?? [];
    assert.equal(
      evaluateShell("aws cloudfront publish-function --name fn --if-match ETAG", rules).permission,
      "ask",
    );
    assert.equal(
      evaluateShell("aws cloudfront create-invalidation --distribution-id E123 --paths '/*'", rules)
        .permission,
      "ask",
    );
    assert.equal(
      evaluateShell("aws cloudfront update-distribution --id E123 --if-match ETAG", rules)
        .permission,
      "ask",
    );
    assert.equal(evaluateShell("aws cloudfront list-distributions", rules).permission, "allow");
  });
});
