# Configuration and secrets

Copy `.env.example` to `.env` for non-secret Compose options. Run
`make secrets-init` to create ignored local secret files. Production operators
must provision independent random values through their deployment secret store.
On native Linux, install the `acl` package and run `make secrets-provision`
after provisioning files. The host files remain owner-private, while ACLs grant
read access only to the non-root container UIDs that consume each secret:
PostgreSQL 999, API 10001, TDLib 10002, media 10003. Do not make secrets
world-readable.

The API consumes `APP_KEY_FILE`, `DB_PASSWORD_FILE`, `TDLIB_INTERNAL_TOKEN_FILE`
and `MEDIA_INTERNAL_TOKEN_FILE`; backend-media consumes only the last one. TDLib consumes its internal token, a 32-byte
hex-encoded database master key and optional Telegram API ID/hash files. Every
`*_FILE` secret must be a regular file (not a symlink), at most 4 KiB, with no
group write and no access for others; one trailing `\n` or `\r\n` is stripped
and an empty or multi-line value is rejected at startup. When
`TDLIB_DATABASE_MASTER_KEY_FILE` is set, the key is read and validated at
startup and a missing or unsafe key stops the process instead of failing later
per account. Secret
contents must never appear in logs,
image layers, Compose defaults, support bundles, or Pebble messages.

`TDLIB_PROXY_MODE` accepts `direct`, `socks5`, `http`, or `mtproto`. HTTP also
supports `TDLIB_PROXY_HTTP_ONLY=true`. Non-direct
modes additionally require host and port and may use username/password/secret
files. `compose.yaml` passes only the non-secret mode, host, and port. Supply
credential file mounts and the corresponding `TDLIB_PROXY_*_FILE` variables in
a deployment-specific Compose override; do not put credentials in `.env`.
Per-account `inherit`, `direct`, `socks5`, `http`, and `mtproto` overrides take
precedence over this global default. PKJS submits a UUID and the proxy material
to the account proxy API. Laravel persists that UUID plus proxy type, server
address and port as display metadata, and the full configuration in an
`APP_KEY`-encrypted column with a monotonic version, so a later reconciliation
restates the same intent instead of one stripped of its credentials. TDLib also
persists the full proxy definition inside its protected volume. Neither copy is
returned by any read model.
Named proxy profiles and the active profile choice are stored in PostgreSQL; TDLib receives only the effective per-account proxy configuration. The default failure policy is `next`: the monitor selects another checked profile. With no alternative it keeps the existing configuration and reports `proxy.no_alternative`; switching to direct requires the explicit `direct` policy or a manual action. `stay` keeps the current profile.

The runtime starts with limits of 500 projected messages per chat, 5,000 per account, 20,000 per process, and approximately 128 MiB of projected message data. The limits are configurable with `TDLIB_CACHE_MESSAGES_PER_CHAT`, `TDLIB_CACHE_MESSAGES_PER_ACCOUNT`, `TDLIB_CACHE_MESSAGES_PER_PROCESS`, and `TDLIB_CACHE_PROJECTION_BYTES`. The TDLib message database keeps offline history beyond RAM eviction. `TDLIB_PREVIEW_MAX_BYTES` and `TDLIB_PREVIEW_TOTAL_BYTES` bound a single preview at 512 KiB and the whole process at 256 MiB. That process budget covers both the bytes reserved for downloads in flight and the bytes of ready previews on disk; when it is full the least recently used ready previews are evicted and their files deleted, so browsing more images than the budget holds keeps working and the actual cache stays bounded. `TDLIB_PREVIEW_FAILURE_TTL_SECONDS` (default 300, at most 86400) is how long a permanently failed preview is remembered before a read retries it. Startup rejects `TDLIB_PREVIEW_MAX_BYTES` above `TDLIB_PREVIEW_TOTAL_BYTES` and cache limits that do not satisfy per chat ≤ per account ≤ per process. Sender names are cached per account up to the per-account message limit and count against `TDLIB_CACHE_PROJECTION_BYTES`.

The same `TDLIB_PREVIEW_*` budget holds the source files of watch images since
Stage 5; the old preview route is gone.

## Images

`MEDIA_BASE_URL` (default `http://backend-media:8082`) and
`MEDIA_INTERNAL_TOKEN` or `MEDIA_INTERNAL_TOKEN_FILE` connect the API to the
media service; without a token the media route answers
`service.media_unavailable`. `MEDIA_CACHE_DIRECTORY` and `MEDIA_CACHE_BYTES`
(default 56 MiB, on a 64 MiB tmpfs in Compose) bound the rendition cache.
backend-media reads `MEDIA_LISTEN_ADDRESS` (default `0.0.0.0:8082`),
`MEDIA_INTERNAL_TOKEN[_FILE]` (at least 32 characters) and `MEDIA_CONCURRENCY`
(default 2, at most 16); Compose also sets `GOMEMLIMIT` below the container
limit. The service logs only status, outcome, output size and duration.

`TDLIB_UPDATES_WAIT_MAX_SECONDS` (default 0, at most 25) enables the internal long-poll `wait` parameter on update reads; 0 keeps updates strictly request/response.
Stage 6 relies on that default: PKJS polls with `wait=0`, and enabling waits
would pin Octane workers and adapter read slots. Stage 6 adds no environment
variables. Its fixed limits are part of the code: 120 `/updates` requests per
minute per token (rate limiter `updates`), a 2 s Laravel → adapter timeout for
updates, a 12 s deadline and one media slot per API instance for image
requests, 4 Mpx sources in backend-media, 35 s read and upstream transport
write/response-header timeouts, and a 40 s server write timeout in both
Caddyfiles. A reverse proxy in front of TeleBezel should allow at least 40 s too.

`make secrets-init` creates the database master key once and never replaces an
existing file. Per-account TDLib database keys are derived with HKDF-SHA-256,
salt `TeleBezel/TDLib/HKDF-SHA256/v1`, and the 16-byte UUID as info. Loss or
replacement of the master key makes existing databases unusable. Zero-account
startup does not require Telegram API credentials; initializing an account
without them returns a safe configuration error.

Provide Telegram credentials only to `backend-tdlib` with
`TELEGRAM_API_ID_FILE` and `TELEGRAM_API_HASH_FILE` in a deployment override.
`TDLIB_USE_TEST_DC` defaults to `false` and becomes part of each storage
identity; changing it for an existing account is rejected.

The API emits one JSON `http_request` record per completed HTTP request with
only a generated request ID, method, route template, and status. It does not
record raw URLs, headers, bodies, or credentials. In the non-root FrankenPHP
container, `LOG_STDERR_STREAM` points to a FIFO in the private storage tmpfs;
the entrypoint forwards that stream to container stderr. Keep the FIFO path and
`LOG_CHANNEL=stderr` together in deployment overrides. The integration test
checks correlation IDs, failure statuses, and synthetic secret redaction.
The TDLib adapter writes the same minimal request metadata as JSON to stderr;
it logs route templates only, never the internal bearer header or proxy values.

## Scheduled maintenance

The Laravel schedule runs `telebezel:accounts-reconcile` every minute and `telebezel:purge-expired` hourly; the Compose `scheduler` service additionally runs `telebezel:proxy-monitor` in its own loop. The monitor checks every 5 seconds; once any account that inherits the active proxy is seen not `ready`, it checks every 2.5 seconds until a minute passes without such an account. The command prints the pause before the next check, and the loop falls back to 5 seconds when the command fails. The purge deletes idempotency keys older than seven days, owner sessions that expired or were revoked more than seven days ago, and bootstrap codes that expired or were consumed more than a day ago. Reconciliation skips active accounts whose runtime snapshot already matches the desired revision, configuration and authorization generation, and reads the Telegram and proxy configuration once per pass.

A permanent reconciliation failure (for example `configuration.invalid` or `storage.invalid_key`) blocks only that revision. `/settings` shows the number of blocked accounts; after fixing the cause run `php artisan telebezel:accounts-unblock [uuid]` to retry. Owner account creation is idempotent per instance, so retrying after signing in again returns the account created by the lost response.

The Laravel session that carries the `/settings` CSRF token lasts `SESSION_LIFETIME` minutes (default 720, matching the 12-hour owner cookie). If it still expires, the page reports that it must be reloaded instead of failing silently. Owner mutations are rate limited to 60 per minute, proxy pings to 6 per minute, and a ping of all profiles stops after 20 seconds.

## Stage 2 configuration

Telegram application credentials and named proxy profiles are entered on `/settings`. Secrets are encrypted in PostgreSQL, sent only over the private adapter contract and never returned by DTOs. Saving commits new desired revisions before best-effort application; scheduler reconciliation completes interrupted work with durable backoff. The retired `global_proxy` settings field is no longer accepted.

For physical Pebble setup, open `/settings` directly in the phone browser and create a device token under Connected Pebbles. The plaintext token is returned once; PostgreSQL stores only its hash. Paste the backend address, HTTPS choice, and token into Clay. This manual handoff does not depend on PKJS continuing execution after Clay closes.
