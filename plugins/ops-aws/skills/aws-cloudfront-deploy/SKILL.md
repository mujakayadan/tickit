---
name: aws-cloudfront-deploy
description: Deploy or update a CloudFront Function (<= 10 KiB), attach it to a distribution's default cache behavior with ETag guards, and invalidate cached paths using typed confirmation. Use when updating CloudFront edge rewrite/header functions or purging CloudFront caches.
---

# CloudFront Function lifecycle & invalidation

Always verify the active account first with `aws_whoami`.

1. **Inspect current state (read-only).**
   - List or describe functions with `aws_cloudfront_functions` (`name` + `stage: "DEVELOPMENT"` or `"LIVE"` returns the ARN and current `etag`).
   - List or inspect distributions with `aws_cloudfront_distributions` (`distributionId` returns the current `etag` and `defaultCacheBehavior.functionAssociations`).
2. **Upsert & publish function (write, typed confirm).**
   - Keep function code `<= 10 KiB` (10,240 UTF-8 bytes) targeting `cloudfront-js-2.0` (default) or `cloudfront-js-1.0`.
   - Ask the user to approve the function name and change, then call `aws_cloudfront_function_upsert` with `confirm: "upsert:<name>"`.
   - Pass `ifMatch` when updating an existing function to guard against concurrent edits.
   - Set `publish: false` if you want to stage in `DEVELOPMENT` first, then promote separately via `aws_cloudfront_function_publish` with `confirm: "publish:<name>"`.
3. **Attach to a distribution (write, typed confirm).**
   - Confirm the target distribution ID, `eventType` (`viewer-request` or `viewer-response`), and published function ARN with the user.
   - Call `aws_cloudfront_function_attach` with `ifMatch` from step 1 and `confirm: "attach:<distributionId>:<eventType>"`. Unrelated `DistributionConfig` fields and the other viewer event type are preserved automatically.
4. **Invalidate cache (write, typed confirm).**
   - Confirm the distribution ID and exact path list (1–50 paths starting with `/`, `*` wildcard only at the end).
   - Call `aws_cloudfront_invalidation_create` with `confirm: "invalidate:<distributionId>"` and report the returned `invalidationId` and `status`.
