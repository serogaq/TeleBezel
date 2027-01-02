# Self-hosted deployment

Start PostgreSQL and TDLib, wait for PostgreSQL health, then run the API image as
an explicit one-shot migration job:

```sh
docker compose up -d postgres backend-tdlib backend-media
make db-migrate
docker compose up -d backend-api
docker compose run --rm backend-api php artisan telebezel:accounts-reconcile
```

`make compose-up` runs the same sequence for every service of the active
Compose config (including `COMPOSE_FILE` from `.env`), waits for health checks
and stops early when a secret file is missing. `make compose-ps`,
`make compose-logs SERVICE=backend-media` and `make compose-down` (volumes are
kept) complete it. One-off commands use `docker compose run --rm backend-api`:
only the entrypoint reads the secret files, so `exec` has no database password.

Before an upgrade, back up PostgreSQL, pull exact image versions/digests, review
`php artisan telebezel:migrate-locked --pretend`, then use the same explicit
migration job shown above. The command obtains a PostgreSQL advisory lock before
the first migration, so separate migration containers cannot execute together,
including initial bootstrap before cache tables exist. A concurrent job exits
with code 75; retry it only after the first finishes. Migrations must use an
expand/contract sequence. Never run
`migrate:fresh` outside disposable environments and never assume an older image
can automatically roll back a newer schema.

Protect `tdlib-data` as credential-sensitive Telegram state. It must not be
copied into PostgreSQL or mounted into the API container.

The public API uses PDO's two-second PostgreSQL connection timeout and libpq
session options limiting normal statements to two seconds and lock waits to
500 ms. One-shot migration jobs override those query budgets to 30 seconds
while retaining an explicit advisory migration lock. Restarted dependencies
should be checked via `/readyz`, not only liveness `/healthz`.

## Stage 2 deployment

Start `backend-api scheduler` after the explicit migration. The `scheduler` service runs `schedule:run` every minute and the proxy monitor every 5 seconds (every 2.5 seconds for a minute after an account on the active proxy is not ready), with a bounded TERM/KILL watchdog; no host cron entry is needed. The scheduled reconciliation pass uses a database cache lock, stops after 45 seconds, prioritizes incomplete lifecycle operations, and never runs migrations. `docker compose run --rm backend-api php artisan telebezel:accounts-reconcile --dry-run` reports desired/runtime state without activating clients. Create the owner entry point with `docker compose run --rm backend-api php artisan telebezel:bootstrap-code` and continue at HTTPS `/settings`.

For public TLS, set `TELEBEZEL_DOMAIN` and `ACME_EMAIL` and add `compose.public-https.yaml`. For fixed-address private TLS, set `TELEBEZEL_LAN_ADDRESS` and add `compose.lan-https.yaml`; run `deploy/export-lan-ca.sh` and transfer only its public outputs. Preserve the Caddy data volume. The Caddy/API network defaults to `10.254.238.0/24`, with Caddy using the high address `10.254.238.254` to avoid Docker's first dynamically assigned addresses. If that range overlaps an existing Docker network, set a free `TELEBEZEL_INGRESS_SUBNET` and a matching high `TELEBEZEL_CADDY_ADDRESS` in `.env`. Existing proxies must be listed explicitly in `TRUSTED_PROXIES`.

Stage 5 adds `backend-media` and the `media_internal_token` secret
(`make secrets-init` or `deploy/setup-secrets.sh` creates it; on native Linux
`make secrets-provision` grants it to UIDs 10001 and 10003). The service needs
no volume and no outbound network.

`deploy/setup-secrets.sh` preserves existing files and refuses to invent a missing key when data volumes exist. Run `deploy/preflight.sh` before startup. Backups include PostgreSQL, stopped TDLib storage, image/config manifests and original keys; test restore with Telegram egress and public ingress blocked.
