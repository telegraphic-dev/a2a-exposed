# Worker

This directory is the `@a2a-exposed/control-core` library and a Worker. The Worker serves `/health`, `GET` and `POST /api/feedback` when `FEEDBACK_REPO` and `FEEDBACK_GITHUB_TOKEN` are set, and the static files in `public/`. The owner pages for an inbox (`/` and `/device`) are on the inbox Worker.

An app imports the published module `@a2a-exposed/control-core`. The source entry is `src/core/index.ts`.

`npm run deploy` applies `migrations/` when `CONTROL_D1_ID` or `CONTROL_D1_NAME` is set, then runs `cf deploy`. D1 is Cloudflare's SQLite database.

The Worker's scheduled handler (every five minutes, when the data plane is bound) calls `runControlMaintenance(env)`. An app with its own scheduled handler calls it too, in place of a bare `flushOutbox`. Each run seals any tenant OIDC client secret still stored in plaintext in `approval_json` into `secrets_enc` (it needs `TENANT_SECRETS_KEY`), queues the new config version, and then flushes the outbox. Rows it cannot seal are left unchanged and counted in an `approval_secrets_migrated` log line. A second run changes nothing. Deploy the data-plane Worker that reads sealed secrets before this control version, so tenants keep account sign-in during the change. It also deletes tenant creation rate counters whose window has ended. It also drops stored Cloudflare refresh tokens of grants idle for a day and logs a `cloudflare_grants_expired` count when it drops any. `runControlMaintenance(env, now)` takes an optional clock for tests.

`createTenant` requires `clientIp`, the requesting client's address (for example the `cf-connecting-ip` header). An empty value returns `{ ok: false, error: "client_ip_required" }` and writes nothing. It has no `freeAgentLimit` input: a create request cannot change the deployment-wide agent cap. Set that cap from configuration with `setFreeAgentLimit` (or `FREE_AGENT_LIMIT`), and per account with the `agent_limit` column.

`BRAND_NAME`, when set, is the name on the shell page. The default name is Inbox.
