# Public pilot deployment and recovery

This is the release runbook, not evidence that production is configured. The public app uses one Node 24 process and persistent SQLite. Record payloads are encrypted; database metadata is not. Protect database files, WAL and backups, and keep the encryption key in a separate restricted recovery store.

## Build and start

The root Dockerfile installs the pinned pnpm version and lockfile, builds the Console, then installs production dependencies in the runtime image. It starts `apps/server/src/public-index.js` directly so Node receives termination signals. Local environment/database files are excluded from the Docker context. Shopify extensions require a separate Shopify CLI deployment.

Locally: Node 24, `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm start:public`. Historical `pnpm start` serves the demo and must not be used for the public deployment.

## Railway test deployments

The development theme sends homepage and product chat to the single-store `bazaar-chat` service at `/api/chat`. The new app embed runs on product pages through the signed Shopify proxy at `/apps/dealify`. A successful pilot health check tells us nothing about the homepage chat. Leave the demo URL in place until a separate preview theme has passed the Shopify app installation checks.

Prepare a clean Docker upload from the reviewed local HEAD. Choose one of the following commands and a new output directory outside the repository.

```sh
bash scripts/railway-context.sh bazaar-preview ../preview-upload
bash scripts/railway-context.sh bazaar-chat ../demo-upload
bash scripts/railway-context.sh dealify-pilot ../pilot-upload
```

The script uses tracked application files only. It excludes the historical Nixpacks manifest, local environment and databases. From the matching output directory, run `railway up --project "$PROJECT_ID" --environment "$ENVIRONMENT_ID" --service "$SERVICE_ID" --detach` after checking all three IDs. Check that Railway uses the Dockerfile command and the assigned port. Do not use a service start override.

- **Development preview** runs on the existing `bazaar-chat` service. The `bazaar-preview` build sets `STOREFRONT_PREVIEW=true` for the development store only. It uses the engine with an illustrative cost-plus-25% floor, requires current CAD catalog data from Shopify and disables seed fallback. It has no Supabase connection, merchant policy changes, AI calls, offer holds, approvals or redemptions. Health requires `preview: true`, `ownerPolicyConfigured: false`, `mirrorSource: "shopify-admin"` and a nonempty catalog. A shop can still sell at ordinary listed prices. Deploy the matching theme script separately so the preview controls are labelled correctly.
- **Restoring binding demo offers** requires the original project owner to recover the Supabase project, verify the original merchant policy and pause setting, and confirm the service credentials and domain. Preserve existing records. Only then replace the preview build with the normal demo build. Check the effective environment for stale overrides and verify the original Console in a development session.
- **Demo** uses `apps/server/src/index.js`, the existing Shopify catalog and Supabase policy. The generated start command disables Backboard and ElevenLabs without changing saved credentials. An explicit `ALLOWED_ORIGINS` replaces defaults and must include the actual HTTPS storefront origin. Require a healthy policy, `mirrorSource` of `shopify-admin`, a nonempty catalog and a real storefront reply. Do not accept the offer during a smoke test. The demo loses in-memory offers on restart.
- **Pilot** uses `apps/server/src/public-index.js` and the existing volume at `/data`. Check that bare visits reach setup help, anonymous merchant API calls return 401 and the registered Shopify launch still works. Keep the actual pilot credentials and data separate from the demo. The current deployment uses disposable credentials.

The Free services sleep and share a usage allowance. Scheduled cleanup and reconciliation can stall when the pilot sleeps. Treat this as a test environment until durable background processing and the recovery steps below are verified.

## Earlier Fly.io trial

The optional [Fly.io manifest](../fly.toml) targets Ashburn, Virginia. Review [platform limits, billing and backup behavior](../research/fly-public-operations.md). On the personal Free plan with a card the proposed Machine and volume use about US$3.84 per 30 days before traffic. Reaching $5 across the organization automatically converts the whole month to paid usage. Without a card the Machine is stopped after five minutes. Check the actual plan, other resources and remaining allowance first. Fly provides no hard spending cap. Confirm the owner accepts this billing exposure before provisioning. Monitor aggregate usage during the pilot and act on low-credit warnings before the threshold is reached.

1. Inventory the old Railway project, any mounted database and pending cleanup jobs. Keep the previous deployment, data and recovery key intact. An offline URL cannot establish that a volume is empty. For an existing pilot, stop source writes and workers, take a consistent SQLite backup, verify it offline and transfer it with the original key before starting the destination. The historical demo used different storage. Never use a synthetic test database or key as the new production store.
2. For a **new** pilot, choose a unique app name in the personal organization. From the repo root use `fly apps create "$FLY_APP" --org personal` after setting `FLY_APP` to that name. For an existing app check its identity, Machines and volumes before changing anything. The config deliberately has no fixed app name. Use the verified app's actual hostname.
3. Stage only this app's settings using Fly Secrets. Set `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `SHOPIFY_APP_URL=https://<reserved-name>.fly.dev` and the base64 `DATA_ENCRYPTION_KEY` from protected storage. Use 32 new random bytes only for an empty installation and escrow the key separately. Add the monitored `SUPPORT_EMAIL` when available. Use `fly secrets import --stage --app "$FLY_APP"` with a private, filtered input on stdin. Never upload a whole demo environment. The manifest supplies port, storage path, hosting disclosure and disabled AI. Keep provider credentials out until the AI review is complete.
4. Run `fly config validate --strict --app "$FLY_APP"`, then `fly volumes list --app "$FLY_APP"`. For a fresh pilot with no existing volume create just one with `fly volumes create dealify_data --app "$FLY_APP" --region iad --size 1 --scheduled-snapshots --snapshot-retention 5`. Reuse that same volume on updates. Stop if it disappears or changes unexpectedly. A new empty volume can pass health checks.
5. Deploy the reviewed commit with `fly deploy --app "$FLY_APP" --ha=false`. The Fly dashboard's GitHub launch is an alternative when the CLI is unavailable. Select this repository and the reviewed branch, root Dockerfile and fly.toml. Check the deployment plan before launch. The GitHub launcher selected internal port 8080 during the first trial even though the manifest specified 3000. Keep the Docker image, Node PORT and Fly HTTP service on 8080. Check the effective service port and /health after each deploy. Use one Machine, one matching volume, shared IPv4 and HTTPS. Avoid multiple writers, extra replicas and automatic deployments from unreviewed branches.
6. Verify `fly status`, `fly checks list`, `fly ips list` and `fly volumes list` with `--app "$FLY_APP"`. Test HTTPS readiness, support, privacy and rejection of anonymous API requests. Record the volume ID and confirm a synthetic setting survives replacement. Keep the previous host available for rollback until acceptance. Do not point Shopify at an unreserved hostname.
7. Once healthy, run `SHOPIFY_APP_URL="https://${FLY_APP}.fly.dev" pnpm configure:shopify` with the matching registered client ID in the environment. Review the app and callback URLs, validate the Shopify configuration, then deploy the Shopify app version and extensions to the registered app. Test on the development store before public distribution. If rollback is needed, pause offers, stop writes and reconcile the latest database and jobs before restoring the previous working app version and URL.

Keep the last working public release and its storage available separately when upgrading an existing pilot.

## Required service settings

- Repository root context and deliberately selected release commit; one replica/process, no autosleep or overlapping processes on the database. Volume deployments incur downtime; high availability is not claimed.
- Persistent `/data` volume with `DATABASE_PATH=/data/dealify.sqlite`; an ephemeral container path is insufficient.
- Required `.env.public.example` values configured as server variables. Never use a test encryption key or replace the existing production key.
- Correct Shopify credentials and stable HTTPS `SHOPIFY_APP_URL`, matching the released app, proxy and webhook configuration.
- Real monitored support email, actual hosting provider/region and finalized privacy/protected-data evidence. AI remains off until [PUBLIC-AI.md](PUBLIC-AI.md) is satisfied.
- Healthcheck `/health` using service `PORT`.

Readiness returns only `{"status":"ready"}` or HTTP 503 with `{"status":"unavailable"}`. It checks Console HTML, database decryption and a committed read/write/delete cycle. It fails during shutdown and does not expose credentials, shop identities or paths. This local check does not certify Shopify/Backboard availability, queue progress or App Store approval.

On SIGTERM/SIGINT, the app marks itself unavailable and stops accepting connections, allows existing HTTP requests up to 20 seconds to drain, then closes workers/storage. Allow enough host termination grace for cleanup and verify a real shutdown. Durable deletion intents survive forced termination.

## Deployment evidence

GitHub CI checks tests, types/build and a Docker smoke test using the Fly port, memory limit, persistent mount, health path and shutdown settings. It checks readiness, authentication rejection, public documents, graceful exit and encrypted settings across container replacement with synthetic configuration. Local source tests do not prove a container build; inspect CI for the proposed commit.

Verify effective settings, Node version, mount permissions and free space in the target environment. Install on the development store, save settings, redeploy and confirm settings/jobs survive. Test authentication, proxy/webhook signatures, theme activation, negotiation, test payment/refund, uninstall and reinstall on the final HTTPS host. Readiness alone cannot replace these checks.

## Backup and restore gate

Before launch, enable and verify daily Fly volume snapshots (configured for five days) and independent SQLite backups, define expiry for manual copies and retained old volumes, and complete a restore drill. This is a proposal, not an enabled schedule. Weekly/monthly schedules change retention promises. Prove SQLite recovery from native snapshots; never copy only the live database without its WAL. Use SQLite's online backup API or `VACUUM INTO` for a consistent application copy and protect its readable metadata. Check integrity and actual record decryption with the matching key.

1. Stop public traffic and workers. Record the restore point and preserve the current volume privately. Inspect the staged replacement mount before restoring.
2. Keep the restored app offline. Verify integrity, key, shop isolation, session expiry and pending jobs with synthetic data first.
3. Reapply every uninstall, customer redaction and conversation deletion received since the backup. This requires bookkeeping outside that backup. **The independent deletion record/replay mechanism is not implemented yet.** Restoring an older production snapshot remains blocked until those deletions can be accounted for; never serve restored shopper data when they cannot.
4. Reconcile Shopify tokens, unknown discount/revocation outcomes and paid orders before resuming offers. Retry provider cleanup with the original provider account; preserve its surviving deletion queue.
5. Run live acceptance, resume traffic, record measured data loss/recovery time, and retire old volumes/manual copies under the approved policy.

## Monitoring and incidents

Fly service health checks remove an unhealthy Machine from routing. With one Machine, a failed check can take the app offline. Configure an independent HTTPS probe with a real recipient and verify failure/recovery alerts. Monitor disk space, restarts, write errors, stale backups and overdue reconciliation/privacy work. Authenticated `/api/app` exposes `ai.pendingDeletion`; aggregate cleanup backlog/retry failures are logged without messages/resource IDs. Reporting exposes pending order synchronization.

Keep offers paused when checkout or storage integrity is uncertain. Preserve cleanup/reconciliation records; do not erase the database, replace its key or switch provider accounts to clear errors. Use normal Shopify checkout as the merchant fallback. Avoid logging tokens, request bodies, raw webhooks, full request URLs or chat text.

Host access logs may contain IPs and request metadata. Obtain actual retention/deletion commitments and finalize `/privacy` before release; its current hosting details remain unfinished.

## Current blockers

Railway Free hosts the isolated pilot with disposable credentials and a separate development preview. The original demo database hostname failed to resolve, so owner access and negotiated checkout remain unavailable on that theme. A no-card Fly trial provisioned a single Machine and volume using disposable settings. Replace all test credentials and the temporary encryption key before any live installation. Source data inventory, continuous hosting, live verification, privacy terms, support email, deletion replay, restore drill, monitoring and Shopify acceptance are pending. CI does not deploy this service.
