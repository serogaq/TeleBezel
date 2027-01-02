# Architecture

```text
Pebble C ⇄ AppMessage ⇄ PKJS ⇄ HTTPS ⇄ backend-api ⇄ PostgreSQL
                                      ⇅ private authenticated HTTP ⇄ backend-media
                                  backend-tdlib ⇄ native TDLib ⇄ Telegram
```

`backend-api` is the only public service. It owns authentication, validation,
rate limiting, idempotency, public DTOs, and application persistence. It never
exposes raw TDLib commands. `backend-tdlib` is a thin lifecycle adapter and has
no PostgreSQL credentials or access.

One long-running TDLib process manages many `ClientManager` client IDs through
a single ordered receive loop. Application account identifiers and preferences live in
PostgreSQL; Telegram authorization/session/database state remains exclusively
inside TDLib storage.

At startup, registry entries enter `awaiting_reconciliation`; discovery never
activates Telegram clients. Laravel submits the current UUID, immutable storage
generation, and monotonic desired revision. The TDLib adapter rejects stale,
conflicting, tombstoned, or identity-mismatched commands before opening storage.
Each initialized client first has its network disabled, then receives TDLib
parameters and proxy configuration, and only then is network access enabled.

The API runs under long-lived Octane workers, so request objects, API clients,
correlation IDs, and response data are request-scoped. The synchronization model
is bounded HTTP plus cursors and short polling (Stage 6); PKJS is not assumed to
stay alive, and nothing depends on a held connection or WebSockets.

## Watch client

The watch app is a set of plain C controllers (session, chats, history, full
text, media, sync) behind one request layer, with Pebble windows on top. PKJS
owns HTTP, cursors, retries and the chat lease, and turns API pages into small
binary records sized to the watch inbox; the watch owns memory budgets and
states page and text limits per request. Screens never trust a late answer:
every response is matched to its request sequence and to the controller's
current account and chat.

### Near-realtime sync

From Stage 6 the screens converge to Telegram while the app is open:

```text
TDLib update → adapter journal → GET /updates (PKJS poll, 2–30 s)
  → dirty ids → bounded re-read (ids=, newest page, chat window)
  → diff against the watch's acknowledged shadow → batch → sync.c applies whole
  → applied-ACK → PKJS updates the shadow
```

The watch says what it shows (`interest`); PKJS polls only that account, reads
only what changed for the view on screen, and sends nothing when nothing
changed. Batches are applied all-or-nothing and acknowledged, one in flight, so
a lost AppMessage, a Bluetooth gap or a PKJS restart is repaired by resending or
by the instance handshake rather than by reloading everything. Event delivery is
quiet: only send results notify.

### Watch memory model

Pebble SDK 4.44 widens the loader's `virtual_size` header field for the static
image (`.text + .data + .bss`) to 24 bits (lifting the old 64 KiB `uint16`
limit), but emery and gabbro still share about 128 KB of app RAM between the
static image and the heap, so the heap remains the place for state. The app keeps one heap
`TbApp` with all controllers and windows, loads its localized strings from a raw
resource into one heap block, allocates draw-time buffers per frame or from a
shared scratch block, and frees window texts with their windows. The release
and the `TB_DIAG` builds are checked against a 58 KiB static budget in CI; see
`app/README.md` for the rules.

### Images on the watch

A photo reaches the watch as TBI1: a palette of up to 16 of the watch's 64
colours and rows compressed so the watch can decode them straight into the
buffer it draws from. The viewer draws into the frame buffer itself instead of
using a `GBitmap`, centring the image; on gabbro it keeps only the pixels
inside the circle, so a full 260×260 colour image needs about 26.5 KB instead
of 33.8 KB. The watch asks for no more than it can hold (`free heap − 18 KiB`,
at most 28 KiB), holds one image at a time and frees it when the reader closes.

### Where images are made

backend-tdlib only chooses and downloads the Telegram file. backend-api owns
everything about watches: the screen spec, the budget, the states and the
rendition cache. backend-media turns the untrusted JPEG into TBI1. It is a
separate service so that decoding foreign files never happens next to
`APP_KEY`, the PostgreSQL password or the internal tokens, and so that pixel
work never occupies one of the API's two Octane workers. It is written in Go:
the standard JPEG decoder is memory safe and fuzzed, the static binary runs on
`scratch` without a shell, and the render of an 800×800 photo for gabbro takes
about 22 ms. It has no volumes, no network egress, no database or Telegram
access, one bearer token and bounded concurrency.

## Trust boundaries

- The public boundary terminates at `backend-api`.
- `api-ingress` is the API's standard bridge network, required for its
  localhost-published port; no other service joins it.
- `api-db` is internal and includes only API and PostgreSQL.
- `api-tdlib` is an internal network containing only API and TDLib.
- `api-media` is an internal network containing only API and backend-media;
  backend-media joins no other network, mounts nothing and holds only its own
  bearer token.
- `tdlib-egress` is attached only to TDLib and provides its Telegram egress;
  the API and PostgreSQL have no direct Internet route in the Compose model.
- The internal HTTP link is bearer-authenticated even on the private network.
- The PostgreSQL and TDLib volumes are never cross-mounted.
- Having an image in a cache never grants access to it: every media request is
  authorised and checked against the current Telegram session first.

## Stage 2 read model

The adapter maintains in-memory projections, a 5000-entry invalidation journal per account and bounded 90-second open-chat leases. HMAC-authenticated cursors provide list/history pagination and replay; Telegram content remains exclusively in TDLib storage. A dedicated scheduler reconciles durable PostgreSQL intent without running migrations.

Reconciliation compares the desired configuration against what TDLib is actually running with, not against the desired fields it has just written. The applied proxy and Telegram credentials are tracked separately from the desired ones and are cleared whenever a client is created or closed, so an operation that failed after its intent was stored is resumed on the next pass and `applied_revision` advances only after a confirmed success.

## Access tokens

Every `/v1` request carries a bearer access token or, for the `/settings` page,
a cookie session. Tokens belong to an instance, are stored only as hashes and
have a type: `device` tokens (watch) may read accounts, chats and messages,
list quick replies and send messages; `maintenance` tokens manage accounts,
proxies, quick replies, devices and tokens. Both may list accounts and quick
replies; only device tokens read Telegram content or send, and only
maintenance tokens change server state. A token
may also be limited to account UUIDs through its claims; an account outside the
claims answers `account.not_found`. A web login issues a short-lived
maintenance token held in an HttpOnly, SameSite=Strict cookie, and every unsafe
request with that cookie must carry an `X-TeleBezel-CSRF` value derived from the
token. The console issues the first token of an installation.

## Write path

A send is a public `POST /v1/telegram/accounts/{uuid}/chats/{chatId}/messages`
with an `Idempotency-Key`. Laravel canonicalizes the text (NFC, at most 4096
UTF-16 units), claims the key per token together with an HMAC of the request,
records a `message_sends` row in `dispatching` and forwards the send to the
adapter with its operation ID. A repeated key with the same request returns the
stored operation; with a different request it is a conflict. The adapter keeps
up to 256 operations per account for 24 hours, binds TDLib's temporary message
ID and settles the operation on `updateMessageSendSucceeded` or
`updateMessageSendFailed`, publishing `send_changed` into the account journal.
Laravel observes those events through `/updates` and the status endpoint and
moves the row to `pending`, `sent`, `failed` or `unknown`. A lost adapter
answer after the request left Laravel becomes `unknown`, which is never sent
again automatically: the watch asks the user to check and only then offers to
send anyway. PKJS is the single `/updates` consumer, tracks its sends with a
short backoff and pushes their state to the watch.

## Load isolation

The HTTP pool, the refresh worker and the interest-lease worker are shared by
every account, so each of them is bounded per account rather than first come,
first served. One account may hold only a small number of read requests in the
pool at once; beyond that a read is refused immediately with `service.busy` and
`Retry-After` instead of waiting for a worker. The refresh worker serves
accounts round-robin from per-account queues, and the lease worker resumes its
scan after the account it served last. A stalled TDLib client therefore costs
its own account its own slots and nothing else.

Stage 6 keeps every request short instead of enlarging the pool. `/updates`
answers immediately (`wait=0`) from the journal, in a slot class of its own that
never waits for TDLib, and has its own public rate budget. Media requests hold
at most one of the two Octane workers per API instance for at most 12 s, and
identical renditions are rendered once (single-flight on a cache lock). Long
polling stays disabled: a held request would pin a worker and a read slot per
account; see `protocol.md`.

## Implementation boundaries

The backend uses `Http/Requests` → controllers → `Services` → repository/TDLib
contracts. Repositories map Eloquent models to DTOs; model instances never cross
into services or HTTP resources. Infrastructure owns the private TDLib HTTP
transport. `Http/Resources` declares response fields and strips undeclared
upstream fields. Error rendering is centralized in Laravel's exception handler.
Cache key construction is centralized by purpose in `app/Cache`.

TDLib's public `TdRuntime` is a facade over request correlation, lifecycle,
authorization, proxy, read-model and interest-lease components. Cursor signing
and the bounded update journal are separate components. Account state lives in `AccountStore`, protected by one mutex; network waits
occur outside that mutex. Request queues and their separate mutex belong only
to `TdRequestBroker`; the receive thread belongs only to `RuntimeEngine`.
Components receive explicit dependencies instead of a shared runtime context.
Lifecycle and authorization commands are parsed into typed values at the facade. `AccountRegistry` and `TdTransport` are replaceable boundaries, with
fault-injecting implementations only in tests. Successful reconciliation is
published only after the completion manifest is persisted.

The migration history describes a first installation: retired pairing and
configuration-launch tables are absent, and account/proxy fields are defined in
their original create migrations. This is a rewritten unreleased history, not an
upgrade procedure for an existing database. Startup still never runs migrations.
