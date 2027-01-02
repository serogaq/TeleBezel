# Persistence boundaries

## PostgreSQL

PostgreSQL belongs only to `backend-api`. Besides access tokens and database
cache locks, Stage 1 stores durable `telegram_accounts` intent and
`account_idempotency_keys`. Account rows contain UUID/generation identity,
lifecycle, monotonic revisions, an optional proxy UUID plus server/port/type display
metadata, operation IDs, and
safe status/error projections. They also hold the account's own proxy
configuration in an `APP_KEY`-encrypted `proxy_config` column with a monotonic
`proxy_config_version`, because a reconciliation must be able to restate the
same intent in full instead of a version stripped of its credentials; that
column is the only place account rows hold a secret, it is never returned by any
read model, and a removed account is scrubbed of it. Account rows never contain
phone numbers, login codes, passwords, QR links, Telegram API credentials or
database keys.
The minimal `getMe` identity projection is response-only and is not persisted.
Idempotency rows survive local account removal.

Later migrations may add application users, Pebble installations, account-ID
mappings, preferences, quick replies, idempotency records, cursors, and
application cache/media metadata when a concrete feature requires them.
Telegram chats, messages, files, authorization keys, and TDLib's internal
database must not be mirrored wholesale into PostgreSQL.

Stage 4 replaces API clients, owner sessions and device rows with one
`access_tokens` table: instance, name, type (`device` or `maintenance`), a
display prefix, the SHA-256 of the token (never the token), JSON claims
(`permissions`, optional `accounts`), expiry, idle timeout, last activity and
revocation. Web logins are short-lived maintenance tokens and are purged after
they expire. Device preferences live in `device_profiles`, keyed by the device
token. `account_idempotency_keys` belongs to a token and is removed with it.
`message_sends` holds one row per send: operation UUID, token, account with its
storage and authorization generation, chat, reply target, the key hash and the
request HMAC, the state (`dispatching`, `pending`, `sent`, `failed`,
`unknown`), the Telegram message id and a safe error code. It never stores the
message text. Rows expire after seven days. `instances.quick_replies_revision`
counts quick reply changes for the watch cache.

## TDLib volume

`tdlib-data` belongs only to `backend-tdlib` and is credential-sensitive. Its
`registry/<uuid>.json` manifests are atomically replaced and contain the
account's full proxy definition; its
`accounts/<uuid>/{db,files}` directories hold TDLib state. Removal preserves a
registry tombstone while deleting the checked account directory.
The API never mounts or manipulates it, and TDLib receives no PostgreSQL
credentials. Cross-boundary operations use the authenticated internal HTTP
contract.

Stage 2 PostgreSQL state additionally includes the single owner, encrypted instance settings, proxy profiles, quick replies and scheduler diagnostics. Telegram chats, messages and files are not mirrored into PostgreSQL. Backup must preserve APP_KEY as well as PostgreSQL, TDLib storage and its master key.

TDLib's message database is enabled under the stable `accounts/<uuid>/db` path with the per-account derived key. The adapter's RAM projections are disposable and bounded; the persistent TDLib database is the source for offline history. `runtime_epoch` changes whenever a TDLib client is created. Manifests store target and applied revisions and a monotonic authorization generation. External departure from an authorized session increments that generation and queues an atomic manifest update; a persistence failure closes reads for the affected account. Laravel learns newer generations from account snapshots and retries a conflicting reconciliation with the newer fence. A restored manifest remains offline until Laravel reconciliation; tombstones never reactivate. An incompatible development database or key must be cleared only through an explicit, verified offline reset of that account's TDLib directory, followed by reconciliation. Do not use Telegram `deleteAccount` for local removal.

Stage 5 adds no PostgreSQL tables. Source images stay in the TDLib volume
under the adapter's file budget. Images prepared for watches live only on the
API container's tmpfs (`/var/cache/telebezel-media`, bounded by
`MEDIA_CACHE_BYTES`, least recently used first), are deleted with the
account's logout or removal and disappear on restart. backend-media keeps
nothing, and PKJS keeps the last ten images in memory only.

Stage 6 adds no PostgreSQL tables or migrations. The update journal, the
media-file demands behind `media_changed` (at most 64 per account) and the
coalesced unread counters live in the adapter's RAM and start empty with every
runtime epoch; a client that held a cursor of the previous epoch resynchronises.
Send rows (`message_sends`) keep serving `GET .../sends?key=` for their usual
seven days. Render single-flight uses short cache locks, never stored data.

On the phone PKJS keeps only what the session needs: sync cursors, shadows,
dirty sets, chat and message texts and images stay in memory and vanish when
the app closes. `localStorage` holds the settings, the view id
(`telebezel.view.v1`), at most 16 send receipts for seven days
(`telebezel-sends`, until the watch acknowledged the final state), the last
prepared draft for one hour (`telebezel-draft`) and cached quick replies, all
bound to a fingerprint of the server address and token. A confirmed logout,
removal or new authorization generation removes that account's draft and
receipts. The watch keeps nothing across launches except what Pebble persists
for the app (none of it Telegram content).

Back up PostgreSQL, the complete TDLib volume, and the database master-key file
together. Restore all three, start TDLib, apply explicit migrations, then run
`php artisan telebezel:accounts-reconcile`. TDLib database encryption does not
encrypt every file in the `files/` directory; protect the whole volume at rest.
