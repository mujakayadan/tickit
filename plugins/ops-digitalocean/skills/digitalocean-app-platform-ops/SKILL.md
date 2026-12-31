---
name: digitalocean-app-platform-ops
description: Operate DigitalOcean App Platform apps with ops-digitalocean tools - check deployment health, read build/deploy/run logs, diagnose failed deployments, and redeploy safely. Use when a DigitalOcean app is down, a deployment failed, or the user asks to redeploy or inspect an App Platform app.
---

# App Platform operations

## Health check
1. `digitalocean_app_list` → find the app and note `activeDeployment.phase` and `inProgressDeployment`.
2. `digitalocean_app_deployments` → recent phases. `ERROR` or `CANCELED` mark the failure point.

## Diagnose a failed deployment
| Phase failed at | Logs to read |
|---|---|
| BUILDING | `digitalocean_app_logs` with `type: "build"` (or `"BUILD"`, `tail`: `1..5000`, default `200`) |
| DEPLOYING | `type: "deploy"` (or `"DEPLOY"` — health checks, crash loops) |
| ACTIVE / crashed restarts | `type: "run"` or `type: "run_restarted"` (case-insensitive), optionally per `component` |

Common causes: a missing env var (compare the spec from `digitalocean_app_get`; values are redacted, names are visible), a health-check port mismatch, or out-of-memory (OOM) on a small instance size.

## Secret injection and redeploy
- To add or rotate component `SECRET` environment variables (default `scope: "RUN_TIME"`) without exposing plaintext values in chat, logs, or shell args, call `digitalocean_app_secret_set` (`ops-digitalocean-write`, typed `confirm: "secret:<appId>:<component>"` or `"secret:<appId>:app"`), supplying `bitwardenMappings` (unlocked via `ops bitwarden unlock`) and/or `envFile` (`path` + `keys`). It preserves existing `EV[1:...]` secrets during `PUT /v2/apps/{appId}`, verifies server-side encryption, and returns `watchCommand` (`ops do deploy-wait <appId>`).
- For a redeploy without spec edits, use `digitalocean_app_redeploy` (write tier, needs approval). Only use `forceRebuild: true` when the cached build is suspect. Wait event-driven via `ops do deploy-wait <appId>` (or inspect `digitalocean_app_deployments`) until `ACTIVE` or failed, and report the outcome.

Never change the app spec through shell `doctl apps update` without a reviewed diff. The hook asks for approval anyway.
