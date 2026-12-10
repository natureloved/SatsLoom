# Deploy

The web app is a static build on Vercel. The API is a long-running process so pay-to-vault watchers can keep running. Render's free web service has no card check and no disk that survives sleep, so the API stores its JSON files in hosted Postgres (Neon or Supabase) and reloads them on every boot.

`GET /api/health` is public, does not query the database, and is what an uptime monitor hits.

Local dev leaves `DATABASE_URL` unset and keeps the JSON file. Tests do the same.

[render.yaml](../render.yaml) is a Render blueprint for the API (`Dockerfile.api`, plan Free, health check `/api/health`). [fly.toml](../fly.toml) remains for a host with a volume. It is not the path below.

Variable meanings are in the [README](../README.md#environment). Names only here. Set the values in the host's dashboard. Never commit them.

## 1. Postgres

Create a free database and copy its pooled connection string (TLS on).

- Neon: New project, then Connect, pooled connection. The host looks like `ep-….neon.tech` and the URL includes `sslmode=require`.
- Supabase: Project Settings, Database, Connection string, URI, Transaction pooler (port 6543). Append `?sslmode=require` if it is missing.

That URL is `DATABASE_URL`. It holds invoice state and the signet vault files, including mnemonics. Treat the database as a secret.

On startup the API runs `CREATE TABLE IF NOT EXISTS satsloom_documents` itself. There is no migration command.

## 2. Render

In the Render dashboard: New, Web Service, connect this repo. Language Docker. Dockerfile path `Dockerfile.api`. Root directory the repo. Instance type Free. Health check path `/api/health`.

Or, from the repo: Render, New, Blueprint, and point it at `render.yaml`. Fill the secrets the blueprint marks as `sync: false`.

| Name | Value |
|---|---|
| `NODE_ENV` | `production` |
| `SATSLOOM_DEMO_MODE` | `false` |
| `SATSLOOM_TACHI_FUND_ENABLED` | `true` |
| `SATSLOOM_DATA_DIR` | `/tmp/satsloom` |
| `SATSLOOM_DATA_FILE` | `/tmp/satsloom/satsloom.json` |
| `SATSLOOM_STORE_NAME` | the name on checkout, for example `Acme Coffee` |
| `DATABASE_URL` | the Neon or Supabase pooled URL |
| `WEB_ORIGIN` | the Vercel origin, for example `https://satsloom.vercel.app` |
| `SATSLOOM_ADMIN_TOKEN` | long random string, operator only |
| `SATSLOOM_PROOF_SECRET` | long random string |
| `SATSLOOM_WEBHOOK_SECRET` | long random string, shared with the shop |
| `SATSLOOM_WEBHOOK_ALLOWED_ORIGINS` | comma-separated https origins of shops that receive webhooks |

`PORT` is set by Render. Do not pin it.

`Dockerfile.api` builds the API bundle and runs `node apps/api/dist/server.mjs`.

Deploy. Open `https://<your-service>.onrender.com/api/health` and confirm `"ok": true` and `"storage": "postgres"`. `paymentExecution` should be `"tachi-signet"` when Tachi is enabled and no LND node is configured.

A free service sleeps after about 15 minutes without traffic. The first request after sleep can take half a minute while Render starts the process, which then reloads Postgres and resumes any pay-to-vault watcher that was still `watching`.

## 3. Uptime ping

In UptimeRobot (free): new monitor, type HTTP(s), URL `https://<your-service>.onrender.com/api/health`, interval 5 minutes. The path needs no token. A 200 keeps the free instance from sleeping. The body is small and does not query Postgres.

## 4. Point the Vercel web app at the API

Vercel project, Settings, Environment Variables:

- `VITE_API_BASE_URL` = `https://<your-service>.onrender.com`

No `/api` suffix and no trailing slash. Vite inlines it at **build** time, so redeploy the web project after saving it. The API's `WEB_ORIGIN` must be that Vercel site's origin or the browser will block checkout.

The web project's `vercel.json` does not rewrite `/api`. The browser calls `VITE_API_BASE_URL` directly.

Locally, leave `VITE_API_BASE_URL` empty. The dev server proxies `/api` to port 3001.

## Lightning on your own node

The Render service above does not include an LND node. Lightning invoices, the L402 paywall, and Lightning payouts need `SATSLOOM_RAIL=lnd` and a reachable node. How that script is wired, and what `GET /api/health` reports, is in [settlement.md](settlement.md).
