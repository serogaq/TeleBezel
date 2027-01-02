# HTTP and Pebble protocols

## Pebble AppMessage

`app/protocol/appmessage.json` holds every numeric value shared by the watch and
PKJS: request kinds, response kinds, result codes, page operations, page flags,
record types, content kinds, service actions, chat types and flags, and the PKJS
error-action map. `app/localization/*` holds the strings. `wscript` runs
`scripts/generate.js` at the start of every `pebble build` (and `npm test` runs
it first), producing `src/c/generated/*`, `src/pkjs/lib/*.generated.js` and the
host test vectors. Generated files are ignored by git.

AppMessage keys are declared in `package.json` `messageKeys` and checked by
`validate_pbw.py`: `REQUEST_KIND`, `REQUEST_SEQ`, `RESPONSE_KIND`, `RESULT_CODE`,
`INBOX_SIZE`, `PAYLOAD`, `ENTITY_ID`, `CHUNK_INDEX`, `CHUNK_TOTAL`, `ACCOUNT_ID`,
`MESSAGE_ID`, `PAGE_OP`, `LIST`, `PAGE_LIMIT`, `TEXT_LIMIT`, `PAGE_FLAGS`,
`RETRY_AFTER`, `DRAFT_ID`, `TEMPLATE_INDEX`, `TEMPLATES_REV`, `ATTEMPT`, `MEDIA_INDEX`, `MEDIA_SPEC`,
`MEDIA_OFFSET`, `MEDIA_TAG`, `INSTANCE`, `BATCH_SEQ`, `OUTCOME`, `VIEW`, `VIEW_LENGTH`, `SYNC_FLAGS`, plus the Clay-only `CONFIG_ADDRESS`, `CONFIG_SSL`, `CONFIG_TOKEN`,
`CONFIG_DEFAULT_ACCOUNT`, which never cross AppMessage. Keys are numbered from 10000 in declaration order and the phone app may keep an installed app's key table, so keys are append-only: `validate_pbw.py` checks every name against its fixed number. Credentials, cursors and view ids never reach the
watch.

### Handshake

The watch opens AppMessage with a 4 KiB inbox (emery and gabbro; diorite and
flint are not supported) and sends `hello` with a non-zero sequence,
`INBOX_SIZE`, the PKJS `INSTANCE` it last talked to (0 on start) and the last
`BATCH_SEQ` it applied. PKJS answers `ready` only after its own `ready` event; a
hello received earlier is held. `ready` carries PKJS's `INSTANCE`, a random
non-zero number below 2³¹ chosen when PKJS starts (AppMessage integers are
signed). The watch retries hello three times (1.5 s each). A `ready` that
arrives after the watch gave up still starts the bootstrap.

When the instance matches, the link continues: PKJS treats a batch the watch
reports as applied as acknowledged, resends an unacknowledged one and keeps its
shadows. A different instance means PKJS restarted: the watch resets its batch
counter, reloads the screens it shows and repeats its interest; PKJS starts
with empty shadows and no pending batches. The watch sends `hello` again when
Bluetooth returns, so a lost connection never needs the app to restart.

A saved Clay configuration that changes the server, the token or the account
namespace makes PKJS drop all read state, leases and pending batches and send
`refresh`; the watch then closes every screen and bootstraps again. Saving only
preferences (archive, unread counter, photos, default account) reaches the
watch as a `prefs` record in a batch without closing anything.

### Settings page

Clay keeps its own copy of submitted fields in `localStorage['clay-settings']`;
PKJS removes `CONFIG_TOKEN` from that copy after every submission and before a
settings page is generated, so the token lives only in PKJS's own settings entry.
The token field shows a "saved" placeholder and leaving it empty keeps the stored
token. When the stored address and token are valid, opening the settings page
first loads the device preferences and the account list (for at most five
seconds) and offers a default-account choice. Saving a different choice for the
same server and token sends `PUT /v1/device/preferences` before the watch is told
to reload, so the new default opens right away. If the accounts cannot be loaded,
the page explains why the choice is missing.

The page also offers "Show archive" (on by default), "Unread counter"
(`chats` or `messages`) and "Photos" (`auto`: load when a message opens, the
default; `manual`: only when the user asks). They are stored on the phone next to the address and
reach the watch in the `prefs` record; preference-only saves send a `prefs`
batch without `refresh` (whereas changing the server, token, or account
namespace sends `refresh`). With the archive hidden the watch shows no archive
row and a server-side `chat_list=archive` preference opens the main list.

### Requests

| Kind | Arguments | Answer |
|---|---|---|
| `bootstrap` | none | one `prefs` record and up to eight `account` records |
| `chats` | `ACCOUNT_ID`, `LIST`, `PAGE_OP` (`first`, `next`, `retry`, `refresh`), `PAGE_LIMIT`, `TEXT_LIMIT` | one `summary` record, then `chat` records in list order |
| `history` | `ACCOUNT_ID`, `ENTITY_ID` (chat), `PAGE_OP` (`first`, `refresh`, `next`, `retry`, `recheck`), `PAGE_LIMIT`, `TEXT_LIMIT` | `message` records, newest first |
| `message` | `ACCOUNT_ID`, `ENTITY_ID`, `MESSAGE_ID`, `TEXT_LIMIT` | `text` records forming the full text |
| `set_default` | `ACCOUNT_ID` (empty clears it) | empty |
| `templates` | `TEXT_LIMIT` (preview bytes) | one `templates` record, then `template` records |
| `draft` | `ACCOUNT_ID`, `ENTITY_ID`, optional `MESSAGE_ID` (reply), `TEXT_LIMIT`, and either `PAYLOAD` (dictated UTF-8, at most 1024 bytes) or `TEMPLATE_INDEX` with `TEMPLATES_REV` | one `draft` record, then `text` records with the canonical text |
| `send` | `ACCOUNT_ID`, `ENTITY_ID`, optional `MESSAGE_ID`, `DRAFT_ID`, `ATTEMPT` | one `send_state` record |
| `send_check` | `DRAFT_ID` | one `send_state` record for the latest attempt |
| `draft_discard` | `DRAFT_ID` | empty; forgets a settled draft |
| `media` | `ACCOUNT_ID`, `ENTITY_ID`, `MESSAGE_ID`, `MEDIA_INDEX` (album item), `MEDIA_SPEC`, `MEDIA_OFFSET` and `MEDIA_TAG` to resume | one `media_info` record, then `media_data` records with the TBI1 stream from the offset |
| `media_cancel` | none | empty; stops the image being fetched or sent |
| `interest` | `VIEW`, `ACCOUNT_ID`, `LIST`, `ENTITY_ID`, `MESSAGE_ID`, `MEDIA_INDEX`, `SYNC_FLAGS` (`focus`, `idle`, `follow`) | none (one-way) |
| `applied` | `INSTANCE`, `BATCH_SEQ`, `OUTCOME`, `VIEW_LENGTH` | none (one-way) |

The watch owns memory, so it states page sizes and text limits; PKJS clamps them.
PKJS keeps the API cursors per account/list and per account/chat. `first`
resets a chat's paging, `refresh` reads the newest page without touching the
older-page cursor, `next` follows `next_cursor`, `retry` repeats a partial page
with `retry_cursor`, and `recheck` repeats the last older range after a
background refresh. An older history page is anchored by `MESSAGE_ID`, the
oldest message the watch holds, and is read with `before_message_id`, so a page
lost to Bluetooth or a PKJS restart continues where the watch stopped. A cursor PKJS no longer holds (for example after PKJS was
restarted) or one the API refuses is answered with `cursor_lost`; the watch then
reloads the first page once.

### Responses and chunking

Every data answer is one or more messages with `RESPONSE_KIND=data`, the request
sequence, `RESULT_CODE`, `CHUNK_INDEX`, `CHUNK_TOTAL`, `PAGE_FLAGS`, optional
`RETRY_AFTER` and an optional byte-array `PAYLOAD`. A payload holds whole
records (`type u8`, `length u16`, body) and never exceeds `INBOX_SIZE - 96`
bytes; only a full message text is split across `text` records, at UTF-8 code
point boundaries. PKJS sends one chunk at a time and waits for the ACK, retries a
rejected chunk twice and then drops the stream. A message that hears neither
ACK nor NACK within 10 s counts as rejected, so a lost callback never stalls
the queue. A newer request of the same kind
aborts the previous HTTP request and drops its queued chunks.

The watch accepts chunks only for a pending sequence and only in order; a gap
fails that request as a protocol error. The request timeout (25 s) restarts with
every chunk. Each screen controller also checks its own generation, account and
chat, so a late answer can never overwrite another screen, chat or account.
Watch sends that find the outbox busy are queued instead of consuming attempts.

Record bodies (strings are `u8` or `u16` length-prefixed UTF-8, integers little
endian):

- `account`: id, name, state (`ready`, `needs_login`, `connecting`,
  `logging_out`, `removing`), flags (`default`).
- `prefs`: default account id, chat list, server host, show archive (`u8`),
  unread mode (`chats`, `messages`), photo mode (`auto`, `manual`).
- `summary`: connection (`connecting`, `updating`, `ready`), proxy (`u8`),
  unread chats (`u32`) and unread messages (`u32`) of the requested list,
  counting only chats with sound on.
- `status`: connection and proxy, as in `summary`, flags (`stale`) and the
  result code of the last failed poll (`u8`, 0 when it succeeded; 4-byte body).
- `chat`: id, title, type, flags (`muted`, `pinned`, `marked_unread`, `mention`,
  `preview_outgoing`, `saved`), unread count, last message date, preview kind,
  action, duration, sender, extra and text. `saved` marks the account's own
  chat, which the watch always names "Saved Messages" with a bookmark icon.
- `message`: id, date, flags (`outgoing`, `edited`, `truncated`), kind, action,
  duration, sender, extra (file name, emoji, title) and text or caption.
- `text`: a part of a full message text.
- `chat` ends with `can_send` (`unknown`, `allowed`, `read_only`, `restricted`,
  `not_member`, `banned`, `secret_chat`, `user_deleted`); `message` has the
  flags `pending`, `failed` and `reply` and ends with the replied message id,
  sender and a short text, then the original author of a forwarded message
  (up to 48 bytes, `name · signature` for signed channel posts). In Saved
  Messages the watch shows names as in groups: the original author for
  forwarded messages and "You" for your own notes; the reader always names the
  sender of an incoming message. `message` then ends with media flags (`image`,
  `spoiler`, `restricted`, `album`, `channel_post`), an album key (`u32`, a hash
  of Telegram's album id, 0 for none), the number of album items in this page
  or of items inside one message such as a link preview carousel or paid media
  (`u8`, `content.media.count`, at most 10) and the post's author signature (up
  to 32 bytes). Such a message also carries the `album` flag. PKJS folds the
  messages of one album into one record, captioned item first; the watch merges
  an album split across pages and keeps the largest count, since the viewer
  learns the real count from `media_info`. In a channel the watch names a post
  by its signature and never repeats the channel's own name.
- `media_info`: state (`ready`, `downloading`, `preparing`, `spoiler`,
  `restricted`, `unsupported`, `unavailable`, `none`), index, count, flags, tag
  (`u32`), total bytes of the stream (`u32`), retry after (`u16`) and the item's
  message id.
- `media_data`: offset (`u32`) followed by stream bytes up to the end of the
  record.
- `templates`: quick reply revision (`u32`), count, flags (`stale`: the list
  came from the phone cache because the API could not be reached).
- `template`: index, full length in bytes, preview.
- `draft`: draft id (`u32`), UTF-8 bytes, UTF-16 units, flags (`too_long`:
  over 4096 units, cannot be sent).
- `send_state`: draft id, state (`pending`, `sent`, `failed`, `unknown`),
  result code, retry after (`u16`), flags (`retryable`, `reply_dropped`,
  `restored`), account, chat, message id, chat title and a 40-character
  preview. `pending_send` has the same body and is sent in the bootstrap answer
  for sends that were still open when the watch app closed.

Telegram ids travel as decimal strings end to end. PKJS validates them as
strings and never converts them to numbers; the watch keeps the string and
parses a signed 64-bit key only for ordering.

`PAGE_FLAGS` mirrors the page contract: `has_more`, `has_more_unknown`,
`partial`, `local_exhausted`, `refresh_pending` (refresh `queued` or `pending`),
`connection_not_ready`, `truncated` for a shortened full text and `stale` for
quick replies from the phone cache.

### Text

PKJS normalizes text to NFC, turns `\r\n` into `\n`, removes control, bidi and
zero-width characters, collapses runs of blank lines and replaces every grapheme
cluster the system fonts cannot draw (ZWJ sequences, skin tones, flags,
astral characters outside a small emoji list) with one U+25AF, the glyph Pebble
uses for missing characters. Truncation is by UTF-8 bytes on cluster boundaries
and ends with an ellipsis. Content that is not text is shown as a localized label
plus its caption or descriptive field (`[Photo] caption`, `[Voice message 0:14]`,
`[File report.pdf]`).

### Results

`ok`, `config_missing`, `config_invalid`, `backend_unavailable`,
`api_unauthorized`, `backend_not_ready`, `protocol_error`,
`account_needs_login` (`authorization.invalid_state`), `account_gone`,
`chat_not_found`, `rate_limited` (with `RETRY_AFTER`), `busy`, `cursor_lost`,
`too_many_views` (`interest.limit_reached`), `message_unavailable`
(`message.cache_miss`), `wrong_token_type` (a maintenance token entered where
a device token is needed), and for sends `send_forbidden`, `reply_unavailable`,
`text_too_long`, `draft_lost` (PKJS no longer holds the draft), `send_unknown`
`send_rate_limited` (with `RETRY_AFTER`), `send_queue_full` (16 sends PKJS
still tracks) and `storage_unavailable` (the phone could not store the send
before posting it). The watch adds its own `phone unreachable`
(`APP_MSG_NOT_CONNECTED` or no PebbleKit connection) and `no response`.

PKJS parses every API response through one envelope parser (`api.js`) that
yields `status`, `code`, `retryAfter` and an `action` from the generated map.
`retry` failures are repeated once when `Retry-After` is at most five seconds and
the first attempt took under eight seconds; rate limits are never retried
silently. Account-level results close the account's screens and explain the
situation over the account list; token and configuration results return to the
connection screen.

### Freshness and side effects

Opening a chat reads the newest page. When the answer says a background refresh
is running, the watch repeats the newest page after 3 s and 8 s at most. After
that the screen stays fresh through the Stage 6 sync (below): PKJS polls
`/updates` while the watch says what it shows and sends the changes as batches,
so neither the chat list nor a chat is re-read on a timer. The chat list is
read when it or the archive opens and on request (pull down, a quick double Up
at the top, or a long Select). An empty older page with a running refresh is
rechecked twice before the watch shows the start of the history. Reading never
marks messages read and never calls `viewMessages` or `openMessageContent`;
unread counters change only through other clients.

### Connection status

The TDLib connection states map to three watch states: `connecting`
(`connecting`, `connecting_to_proxy`, `waiting_for_network`, `unknown`),
`updating` and `ready`. Every chat page brings the current state in its
`summary`; afterwards PKJS sends a `status` record in a batch whenever the
state, the proxy flag or its own freshness changes. `stale` means the screen is
not confirmed fresh: two polls in a row failed (the code says why) or the watch
lost Bluetooth.
The status bar then shows a warning icon; what is on screen stays in memory.

- `connecting`: after 14 s in the state the watch shows "Can't connect to
  Telegram" with "Try changing the proxy" or "Try enabling a proxy".
- `updating`: after 20 s, "Updating chats is taking long…".

A change between `connecting` and `updating` restarts the window; reaching
`ready` clears the error. "Refresh" restarts the window and reloads the list.
The windows run only while the chat list is on screen and the app has focus.

### Images

The watch describes itself in `MEDIA_SPEC` (8 bytes): width and height
(`u16`), shape (`rect` or `round`, with bit 7 set to reveal a spoiler), the bit
depths it draws (`p4`, `p2`, `p1` as a bit mask) and the bytes it can allocate
(`u16`). The budget is `min(28 KiB, free heap − 18 KiB)`, so the heap never
falls under the 16 KiB floor; below 4 KiB the watch shows "Not enough memory"
and asks for nothing.

TBI1 is the only image format. A 22-byte header (`TB`, version 1, bits per
pixel, shape, colour count, width, height, canvas width and height, a `u32` tag
and the CRC-32 of the unpacked rows, all little endian) is followed by the
palette as `GColor8` bytes and the compressed rows. The image is centred on the
canvas. A `round` canvas stores only the part of each row inside the circle
whose diameter is the canvas width, one pixel of slack on each side; the watch,
PKJS test encoder, the Go renderer and PHP compute the same spans. Rows start
on a byte boundary, pixels most significant bits first. The compressed stream
has three operations: `0x00-0x7F` copies n+1 literal bytes, `0x80-0xBF` repeats
the next byte (n & 63)+3 times, `0xC0-0xFF` copies (n & 63)+3 bytes from a
16-bit distance back in the output. The watch decodes straight into the image
buffer, so a chunk may end anywhere and no compressed copy is kept, and it
checks the CRC at the end.

The first chunk of a `media` answer starts with `media_info`. While Telegram is
still downloading or the server is preparing, PKJS waits up to four seconds and
then answers the state with `retry_after`; the watch asks again, for at most 30
seconds. A `ready` answer carries the whole stream in `media_data` records of
about 3.9 KB. If a transfer times out after some bytes arrived, the watch asks
again with `MEDIA_OFFSET` and `MEDIA_TAG`, at most twice; PKJS continues from
its cache when the tag matches and otherwise restarts with the new tag, which
makes the watch drop what it had. A corrupt stream is fetched once more and
then reported. A newer `media` request replaces the older one, and
`media_cancel` (sent when the viewer or reader closes, or another item opens)
aborts the download and drops queued chunks. Every answer is matched to the
pending request and to the account, chat, message, item and tag on screen, so
a late image never lands on another message or account.

PKJS keeps the last ten images in memory, keyed by server and token, account,
chat, message, item and spec, and never in `localStorage`; a settings change
clears them, and a cached image is used only after the API confirmed its
`variant` (see "Stage 6 sync"). Image chunks travel in a separate low-priority
lane and are cut from the cached stream only when they are sent: urgent answers
always go first, and after at most four sync messages or one second one image
chunk goes out.

### Replies and sends

A draft lives in PKJS. Dictated text or the chosen quick reply is canonicalized
there (NFC, `\n` line ends, control characters removed, trimmed), given a
`u32` draft id and echoed back so the review page shows exactly what will be
sent. Quick replies come from `GET /v1/quick-replies` and are cached per server
and token; a template is chosen by index and revision, and a changed revision
answers `cursor_lost` so the watch reloads the list.

Every `send` names the draft and an attempt number. PKJS keeps one
`Idempotency-Key` per draft and attempt, so repeating a `send` with the same
attempt (for example after a lost AppMessage) returns the same operation and
never posts twice. A lost HTTP answer is repeated with the same key at most
three times within 20 s. Only one send may be dispatching at a time; another is
`busy`. "Send again" after `failed` and "Send anyway" after `unknown` use a new
attempt and therefore a new key; `unknown` is never retried by itself.

Sends are stored in `localStorage['telebezel-sends']`: at most 16 entries,
each kept for seven days and bound to a 64-bit fingerprint of the server address
and token; changing either clears them. An entry is written before the POST; if
the write fails the watch gets `storage_unavailable` and nothing is posted, and
with 16 entries that are not yet settled on the watch it gets `send_queue_full`.
A settled send stays a receipt until the watch acknowledged its final state in
a batch, so a result is never lost between the API and the watch, and a replayed
batch never shows a second notification. The last prepared draft is kept for one
hour in `localStorage['telebezel-draft']`, so a PKJS restart between review and
send does not lose the text.

While a send is `pending` or `unknown`, PKJS polls the account's `/updates`
through the sync coordinator with delays of 2, 4, 8, 15 and 30 s for at most two
minutes. A send whose POST answer was lost has no operation id; PKJS then asks
`GET .../sends?key=` with the same idempotency key, which finds the operation
without creating one. Operations PKJS does not hear about are checked with the
status endpoint. Changes reach the watch as `send_state` records in urgent
batches. Leaving the compose screens keeps the send going; its progress then
appears as a notification card.

## Public HTTP

- `GET /healthz`: unauthenticated process liveness, dependency-free.
- `GET /readyz`: unauthenticated aggregate readiness with deliberately minimal output. The
  result is cached for five seconds, so probing it cannot drive load onto PostgreSQL or TDLib.
- `GET /v1/status`: bearer-authenticated stable readiness DTO.
- `/v1/telegram/accounts`: paginated durable account slots, creation, and local removal.
- `/v1/telegram/accounts/{uuid}/authorization`: authorization snapshots and versioned actions.
- `/v1/telegram/accounts/{uuid}/proxy`: assign or replace a UUID-addressed proxy;
  responses expose the UUID, server/port/type display label, and revisions, while
  TDLib owns the operational definition.
- `/v1/telegram/accounts/{uuid}/logout`: durable Telegram logout intent.
- `GET /v1/quick-replies`: `{items, revision}`; the revision grows with every
  change.
- `POST /v1/telegram/accounts/{uuid}/chats/{chatId}/messages`: send a text
  message, see "Message sends".
- `GET /v1/telegram/accounts/{uuid}/sends/{operationId}`: the state of one send
  made with the same token.
- `GET /v1/telegram/accounts/{uuid}/sends?key=`: the same, found by the
  `Idempotency-Key` of a POST whose answer was lost; never creates a send
  (`operation.not_found` 404 when the key is unknown to this token).
- `GET /v1/telegram/accounts/{uuid}/chats/{chatId}/messages/{messageId}/media`:
  a message image prepared for a watch, see "Stage 5 media".
- `GET /v1/telegram/accounts/{uuid}/updates?types=chat,message,send,connection,unread,media`:
  journal events of the chosen groups (all by default), `cursor`, `has_more`,
  `status`, and `authorization_generation`. `send_changed` events reach only the token that made the send. See
  "Stage 6 sync".

### Tokens and permissions

Bearer tokens are `tb_` plus 43 base64url characters and are stored as SHA-256
hashes. `device` tokens carry `accounts.read`, `messages.read`,
`messages.send`, `quick_replies.read` and `device.preferences`; `maintenance`
tokens carry `accounts.read`, `accounts.manage`, `quick_replies.read`,
`quick_replies.manage` and `settings.manage`, so only device tokens read
messages or send and only maintenance tokens change anything but preferences. A route outside the token's permissions is
`auth.insufficient_scope` (403). Claims may limit a token to a list of account
UUIDs; other accounts answer `account.not_found` and are left out of lists. The
settings page logs in with the owner password and receives a 12-hour
maintenance token (30 minutes idle) in the `telebezel_session` cookie
(HttpOnly, SameSite=Strict) plus a CSRF value; unsafe cookie requests must send
it in `X-TeleBezel-CSRF`. A request with an `Authorization` header is judged by
the bearer alone. `php artisan telebezel:api-client-issue --type=device|maintenance`
issues tokens from the console. Device tokens are limited to 60 requests per
minute, maintenance tokens to 240.

### Message sends

The body is `{"text": "...", "reply_to_message_id": "123"}` with an
`Idempotency-Key` header (8–200 characters). Laravel converts the text to NFC,
rejects empty text and more than 4096 UTF-16 units with
`message.text_too_long` (422), and checks the key per token: the same key with
the same account, chat, reply and text returns the stored operation, a
different request is `operation.conflict` (409). A new send is stored in
`message_sends` as `dispatching` and forwarded to the adapter with its
operation UUID; the answer is `202 {"operation": {id, state, chat_id,
reply_to_message_id, message_id, error, retryable, reply_dropped}}`.

Refusals by TDLib or Telegram are not HTTP errors: they arrive as a `202`
operation in the `failed` state. States: `pending` (TDLib accepted it, Telegram
has not confirmed), `sent`, `failed` (with `error.code`: `message.send_forbidden`,
`message.reply_unavailable`, `message.text_too_long`,
`message.send_rate_limited` with `retry_after`, or `message.send_failed`) and
`unknown` (the adapter was reached but did not answer, or lost the operation).
`sent` and `failed` are final; `unknown` changes only to a final state. If the
adapter could not be reached at all the send fails with
`service.tdlib_unavailable` (503) and nothing is stored as sent. Sends share an
account budget of 20 per minute (`message.send_rate_limited`, 429). A reply to
a message that disappeared is sent without the reply when TDLib allows it and
reports `reply_dropped`. Chats and messages carry `can_send {text, reason}`,
`reply_to {message_id, sender_name, text}` and `sending_state` so clients can
show the write row and pending marks without extra calls. A forwarded or
imported message carries `forward_from {type, id?, name, fallback, signature?}`:
`type` is `user`, `chat` (groups and channels) or `hidden` (a user who hides
their account, or an imported sender); `name` is resolved from the same cache as
`sender` and may be `null`, in which case `fallback` names it.

### Errors

Errors use `{"error":{"code":"..."},"request_id":"..."}` and never include
upstream details. Status responses set `Cache-Control: no-store` and
`X-Request-ID`. Routing and persistence failures use the same envelope: an
account path segment that is not a UUID is `account.not_found` (404) before any
query runs, an unknown owner resource is `proxy.not_found`, `device.not_found`
or `quick_replies.not_found`, an unknown route is `http.not_found`, an invalid
database value is `request.invalid` (422), a constraint violation is
`operation.conflict` (409), and only connection failures are
`service.database_unavailable` (503). A stored secret that the current
`APP_KEY` cannot decrypt is `storage.invalid_key` (503) and is logged without
the value. Per-account rate limits key on the lower-cased UUID. Every 429
carries `Retry-After`.

`GET /{uuid}/authorization` (which can carry a QR login link) and
`GET /{uuid}/proxy` require a maintenance token or a web session, like the
matching mutations; a device token receives 403.

## Internal HTTP

- `GET /healthz`: private process liveness.
- `GET /internal/v1/status`: private bearer-authenticated TDLib initialization status.
- `GET/PUT /internal/v1/accounts[/{uuid}]`: batched snapshots and reconciliation.
- Account-scoped authorization, logout, proxy, and removal commands carry UUID,
  storage generation, revision, and operation identity.
- `POST /internal/v1/accounts/{uuid}/chats/{chat}/messages`: send with
  `operation_id`, storage and authorization generation, text and optional reply;
  `GET /internal/v1/accounts/{uuid}/sends?ids=` returns up to ten operations.
- `GET /internal/v1/accounts/{uuid}/chats/{chat}/messages/{msg}/media?index=&min_side=&reveal=&bytes=`:
  the item of an album, or the item inside one message for link preview
  carousels and paid media, its state and the file a watch image is made from; with
  `bytes=1` and a downloaded file also the file itself, see "Stage 5 media".
  The adapter keeps at most 256 operations per account for 24 hours, answers a
  repeated `operation_id` with the stored operation and publishes
  `send_changed` and `connection_changed` into the update journal.

The worker pool keeps two of its eight threads for requests that are not
account-scoped (`/healthz`, status, snapshots). Account reads may hold two
slots per account and account commands and interest changes three, so stalled
TDLib calls for one account cannot starve health checks or other accounts. A
refused request is `service.busy` (503) with `Retry-After: 1`.

Interest principals are validated the same way on every route: the type is
`device`, `api_client` or `maintenance` and the id is a UUID; anything else is
`request.invalid` (422), so a crafted id cannot escape the per-principal lease
limit.

A Telegram flood wait (`FLOOD_WAIT_N` or a 429) is always
`authorization.flood_wait` (429) with `Retry-After: N`; the account's
`resend_after_seconds` is extended to at least N. `authorization_version`
changes only when the authorization state or its visible data changes, so a
repeated identical state does not invalidate a pending action.

Ready data requires `status=ready`, `client_manager=ready`, non-empty bounded
`service_version` and `tdlib_version`, and a non-negative integer `accounts`.
The producer and consumer share fixtures under `tests/contracts/`; malformed or
contradictory upstream data becomes a redacted `service.tdlib_unavailable`, not
public diagnostics. This is a curated adapter contract, not a TDLib JSON/command
proxy.

JSON command bodies are limited to 16 KiB. Public and internal responses use
curated envelopes and never expose raw TDLib objects or error text. A validated
`X-Request-ID` is propagated through both services. HTTP timeout does not cancel
a command already submitted to TDLib; unknown outcomes use
`operation.outcome_unknown`.
An internal control operation has one monotonic deadline of at most eight seconds,
including sequential TDLib RPCs and close waits. The Laravel gateway has a ten
second timeout. Reconciliation retries durable intents after unknown outcomes.

## Stage 2 reads and device setup

The owner issues a device bearer manually because PebbleKit does not continue navigation after Clay closes. The owner page displays the bearer once and server storage retains only its hash. It is typed into Clay, and PKJS then keeps it only in its own phone-local settings entry. It is removed from Clay's stored copy and from the settings page URL, and it is never sent to the watch. Chat list, history, message, interest and update endpoints are specified in `openapi-stage2.yaml`.

History cursors bind chat, storage generation, authorization generation and anchor. List cursors additionally bind main/archive and expire after 15 minutes. Update cursors bind runtime epoch and require resync after restart or journal overflow. Reads never call `viewMessages`, `openMessageContent` or a read-marker command.

Every cursor is authenticated with HMAC-SHA256 over the internal token, not with a plain hash of a secret and a payload. Each kind of cursor has its own purpose label — list, history, update — so one minted for one kind can never be replayed as another. Signatures are compared in constant time. One strict parser accepts a numeric field only when the whole field is consumed and the value fits its type, so a numeric suffix, a stray sign or an overflowing value is rejected rather than truncated. Plain SHA-256 remains in use for non-authenticated revision fingerprints.

Numeric path and query parameters go through that same parser at the internal boundary. Overflow, an invalid sign and a numeric suffix all produce `request.invalid` (422); they are never reported as an internal error.

Account creation, proxy changes, logout, and removal return `202 Accepted` once their durable intent is stored. `desired_revision` identifies that intent; `applied_revision` advances only after the adapter confirms it. Poll the account snapshot to observe completion or a safe deferred error. Reusing an idempotency key with the same creation body returns the existing account; changing the body returns `operation.conflict`.

Device credentials may read accounts, chats, history, updates, manage interests, and change their own preferences. Account creation and removal, Telegram authorization and logout, and proxy or credential changes require an owner session or a maintenance bearer. Existing service API client tokens are classified as maintenance credentials. The private adapter bearer never authorizes a public route.

Chat `has_more` is `null` until `loadChats` confirms exhaustion. A chat list cursor is invalidated only by a movement at or above its own boundary: chats that `loadChats` appends below the tail of an already delivered page do not force `sync.resync_required`, and main and archive are tracked separately. A cursor older than the retained ordering history is refused conservatively.

The history page contract is exact:

- `items` is the page, newest first, and never contains the anchor itself.
- `local_exhausted` is true only when TDLib reported that local storage holds nothing older than the anchor. It does not prove the beginning of Telegram history.
- `partial` is true when this page could not be completed from local storage: a short page that is not exhausted, a failed local read, or a read deadline. It is independent of `local_exhausted`.
- `next_cursor` is non-null only when the page advanced, that is when an older message than the anchor was returned. It is the only field that authorises a client to move on.
- `retry_cursor` is non-null exactly when `partial` is true, and repeats the same range. It can appear without `next_cursor`.
- `has_more` is `true` when `next_cursor` is non-null, `false` when the page is complete and `local_exhausted`, and `null` when neither is known.
- `fallback_reason` names why a page is incomplete: `read.deadline`, `read.unavailable` for history, `load_failed` for chat lists, otherwise `null`.
- `refresh` is the state of the background refresh for this exact page: `queued`, `pending` (already running), `completed` (the last refresh changed data), `unchanged` (the last refresh found nothing new and is suppressed for a few seconds), `saturated` (the queue is full) or `stopped`.

A local miss for one message is `message.cache_miss` (404), distinct from confirmed removal. Reads return local TDLib data first and enqueue a deduplicated background refresh that uses the same page definition as the local read, anchor exclusion included. A refresh publishes `message_changed` only when a projection actually differs from the cached one, so repeatedly reading an unchanged message cannot grow the journal. `source` describes the returned data and `stale` means freshness is unconfirmed.

Read and update cursors are scoped to the account UUID, storage generation, authorization generation, and runtime incarnation. Every read — chat list, single chat, history page and single message — returns an `updates_cursor` that records the journal sequence captured when the read's session fence was taken, before any TDLib call, so changes during that read, in any chat, remain replayable. Clients keep one journal cursor per account and advance it only from `updates` responses; a read's `updates_cursor` is adopted only when the client has no cursor yet or has just resynchronised from the chat list, never to replace a cursor it already holds.

Whenever an account leaves the authorized state, its runtime incarnation is replaced and the whole session projection is dropped, so every cursor of the previous session stops validating. Unless the transition is a local close, or an operation such as logout already advanced it, the authorization generation is advanced too and persisted in the manifest. Until that write succeeds the account stays closed for reads and the write is retried; a restart always starts a new incarnation.

`chat_changed` events carry `field`: `new`, `title`, `position`, `last_message`, `draft`, `read_inbox`, `read_outbox`, `unread_mark`, `unread_mention`, `unread_reaction` or `notifications`. Clients that do not know a value must treat the event as a generic change. Chat projections include `unread_mention_count`, `unread_reaction_count` and `notifications` (`use_default_mute_for`, `mute_for`). A lost journal range yields `sync.resync_required`. Safe errors use `account.not_found` or `account.gone`, `message.cache_miss`, `authorization.invalid_state`, `service.busy`, `read.deadline`, `interest.limit_reached`, and `sync.resync_required` as appropriate.

Interest leases share a per-chat `closed/opening/open/closing` transition. Explicit lease operations wait for the shared transition result; expiry and principal revocation update the same desired count. A refused `openChat` is a confirmed failure and drops the leases for that chat with `telegram.operation_failed`. An `openChat` TDLib never answered is a different outcome: the caller receives `operation.outcome_unknown` (504), the chat is treated as open, and dropping the interest therefore still produces a real `closeChat`, so a late success cannot leave a chat open in Telegram. A refused close is retried a bounded number of times and then accepted as closed. Ordinary cached GETs renew the lease without waiting for `openChat`, so a slow Telegram connection does not hold up local history.

Each account may hold only a small number of read requests in the shared HTTP worker pool at once. Beyond that the surplus request is refused immediately with `service.busy` (503) and `Retry-After`, so an account whose TDLib client has stalled cannot occupy every worker and stall reads for other accounts. The background refresh worker serves accounts round-robin with a bounded per-account queue, and the interest-lease worker resumes its scan after the account it served last.

## Stage 3 read contract additions

`content.kind` names the message type: `text`, `photo`, `video`, `voice_note`,
`video_note`, `sticker`, `document`, `audio`, `animation`, `location`, `venue`,
`contact`, `poll`, `dice`, `call`, `game`, `story`, `expired`, `paid_media`,
`service` or `unsupported`, with `fallback_key` `message.<kind>` for every kind
except `text`. `content.text` carries the text of a text message and the caption
of media, the address of a venue, a poll question or a custom service text; it is
omitted when empty. Descriptive fields are optional: `duration` (seconds),
`emoji` (stickers, dice), `title` (file name, audio performer and title, venue,
contact name, game, new chat or topic title) and `action` for service messages
(`members_added`, `member_joined`, `member_left`, `title_changed`,
`photo_changed`, `chat_created`, `pinned`, `screenshot`, `contact_joined`,
`video_chat`, `auto_delete`, `upgraded`, `topic_created`, `custom`). The chat
list of an account that is not authorized answers `authorization.invalid_state`
(409) like every other read, and `last_message.sender.name` is filled from the
same sender cache as history pages.

Chat pages also carry `unread: {chats, messages}`: TDLib's
`updateUnreadChatCount` and `updateUnreadMessageCount` unmuted counters of the
requested list, reset with the session. A chat projection carries
`is_saved_messages`, true for the private chat of the account with itself.

`GET /v1/telegram/accounts/{uuid}/updates` is the single event endpoint. Besides
the journal it returns `status: {connection, proxy}`: the TDLib connection state
and whether the account connects through its own proxy or an active global
profile other than `direct`. The internal answer carries `connection`; Laravel
adds `proxy`. In Stage 6 the same endpoint carries Telegram updates.

Shared read-contract fixtures live in `tests/contracts/read-api/`. The functional
suite compares the shape of real chat-list, history and updates responses against them
and rewrites them when run with `TELEBEZEL_UPDATE_CONTRACTS=1`; the PKJS tests
decode the same files.

## Stage 5 media

A message projection carries `is_channel_post` and, when it has an image or a
restricted one, `content.media`: `type` (`photo`, or `thumbnail` for the still
frame of a video, GIF, video message or file), the original `width` and
`height`, `has_spoiler`, `album_id` (a string shared by one album) and
`restriction` (`self_destruct`, `paid`, `expired` or `null`). File ids, unique
ids and paths never leave the adapter.

`GET .../messages/{messageId}/media` takes the watch spec (`width`, `height` up
to 260, `shape`, `budget` 2–28 KiB, `formats`, `index` up to 9 and `reveal`)
and answers `{state, retry_after, index, count, item_message_id, has_spoiler,
rendition?}`. The rendition carries `tag`, `width`, `height`, `shape`,
`format`, `crc32` and the TBI1 stream in `bytes_base64`. The route needs
`messages.read`, respects account claims and the account lifecycle, and has its
own limit of 40 requests per minute per token.

Laravel first asks the adapter for the item: the adapter reads the message
locally, finds the album with a local `getChatHistory` around it (albums have
at most ten items), and answers `spoiler` without `reveal=1`, `restricted` for
secret, self-destructing and paid media (it never calls `openMessageContent`),
`unavailable` for expired media or a download that failed four times,
`unsupported` when there is no JPEG to show, or the file state. It picks the
smallest photo size whose long side covers the screen (a JPEG thumbnail for
other kinds) and starts an asynchronous `downloadFile` at priority 24, so no
worker waits for Telegram; a download nobody asks about for 30 seconds is
cancelled and its file deleted. Downloads share the adapter's file budget
(`TDLIB_PREVIEW_*`) with least-recently-used eviction, and entries of an older
session are dropped as soon as the account is read again.

A ready file is looked up in the rendition cache under a key made of the
account, its storage and authorization generations, the runtime epoch, the item
id, Telegram's unique file id, the canonical spec and the pipeline version.
Otherwise Laravel fetches the bytes (`bytes=1`, at most 1 MiB), sends them to
backend-media, checks that the answer is a TBI1 image for this screen within
the budget and stores it. The cache lives on the API container's tmpfs,
bounded by `MEDIA_CACHE_BYTES`, evicts the least recently used and loses
everything on restart; logout and removal delete the account's renditions.

backend-media (`POST /internal/v1/render`, bearer `MEDIA_INTERNAL_TOKEN`) takes
a JPEG up to 5 MB, refuses images above 8192 px on a side or 4 Mpx before
decoding (Telegram photo sizes chosen for a watch stay far below that), decodes
at most one source above 1 Mpx at a time, box-averages a source above 2 Mpx
while converting it so the float working copy stays under about 24 MB, checks
for cancellation between stages, renders within three seconds and at most two
at a time (otherwise
`service.busy` 503 with `Retry-After: 1`). An unreadable image is
`media.unsupported`, which the public API reports as the `unsupported` state; a
busy renderer becomes `preparing`; an unreachable one is
`service.media_unavailable` (503).

## Stage 6 sync

### Short polling instead of long polling

PKJS polls `GET /v1/telegram/accounts/{uuid}/updates` with `wait=0`. A held
request would occupy one of the two Octane workers and one of the adapter's two
read slots per account for its whole duration, so long polling is not used; the
internal `wait=N` parameter stays disabled (`TDLIB_UPDATES_WAIT_MAX_SECONDS=0`).
The adapter serves `/updates` from the journal in its own slot class (two per
account) that never touches TDLib, so a poll never waits behind a history read.

Only the account the watch shows is polled. The tempo follows the watch's
`interest`:

| Watch | Interval |
|---|---|
| Chat list, chat, reader or viewer on screen, a change in the last 30 s | 2 s |
| Same, quiet for 30 s, or the account list on screen | 5 s |
| No button press for 3 minutes (`idle`) | 15 s |
| App without focus (a notification or another app on top) | 30 s |

A page with `has_more` is followed at once, at most three pages before the
coordinator yields for one tick. A failed poll backs off 1, 2, 4, 8, 15 and 30 s
with ±20 % jitter and honours `Retry-After`. Leaving the app stops everything;
the next start begins without a cursor.

The cursor belongs to PKJS: one per account, in memory only, moved only by an
`/updates` answer. `sync.resync_required` (an evicted journal, a restarted
adapter or another authorization) drops it; the next poll starts without one and
every view of that account is re-read once. The cursor never reaches the watch
and is never logged.

`/updates` carries these events:

| Type | Fields | PKJS reaction |
|---|---|---|
| `chat_changed` | `chat_id`, `field` | marks the chat dirty in the chat list |
| `unread_changed` | `list` | marks the list's counters dirty (one event per list, coalesced in the journal) |
| `message_changed` | `chat_id`, `message_id` | marks the message dirty in that chat |
| `message_deleted` | `chat_id`, `message_id` | removes the message |
| `media_changed` | `chat_id`, `message_id`, `index`, `state` (`ready`, `failed`) | refreshes the viewer when it shows that item |
| `send_changed` | `operation_id`, `state`, … | settles a send (see Replies and sends) |
| `connection_changed` | `connection` | updates the status |

`types=` filters them; the public API rate-limits `/updates` separately (120 per
minute per token, route `updates`) so polling never eats the read budget.

### Dirty set and reads

Events only mark ids dirty. For the view on screen PKJS keeps at most 16 dirty
ids; more, or a resync, mark the whole view. It then reads what changed: a chat
list window (first 50 chats), or `GET .../messages?ids=` (up to 20 ids, answered
with `items` and `missing`) for messages, or the newest page for a whole chat.
Reads for one view are at least 3 s apart and at most 30 per minute in total.
A hidden chat list keeps its shadow and dirty marks so returning to it patches
in place; other views that are not on screen are not read and drop their dirty
marks when left so the next open reads them fresh.

### Shadows, diffs and batches

For each view PKJS keeps a shadow: the records the watch acknowledged, keyed by
stable ids with a 32-bit hash of each record. A fresh read is compared with the
shadow and only the differences become operations: `chat` or `message` records
for new and changed items, `chat_at` to place a chat at an index, `remove` for
deleted ones and `invalidate` for things the watch must re-read itself.

A batch is one `RESPONSE_KIND=batch` message with `REQUEST_SEQ` = batch sequence
(`u16`, 1…65535, wrapping) and a payload that starts with a `batch` record:

- `batch`: instance (`u32`), account, view (`none`, `accounts`, `chats`,
  `history`, `reader`, `media`), list (`u8`), chat.
- `chat_at`: index (`u16`) for the `chat` record that follows.
- `remove`: id.
- `invalidate`: view, reason (`reload`, `changed`, `ready`), chat, message,
  index.

Other records (`account`, `prefs`, `status`, `summary`, `chat`, `message`,
`send_state`) keep their usual bodies. A batch fits one AppMessage; an oversized
chat or history diff emits `invalidate(reload)` rather than splitting across
multiple batches.

The watch checks the batch against what it shows (`present`): another
instance, account, chat or list is `skipped`; a screen that is still loading or
being pulled is `deferred`; a batch that does not fit (for example a
`chat_at` past the end) is `rejected` and the watch reloads that view itself.
Otherwise every record is validated first and then applied, so a batch is
applied whole or not at all. The watch then posts `applied` with the outcome
and the number of items it holds (`VIEW_LENGTH`), which lets PKJS notice a
shadow that drifted. A repeated sequence is answered with the stored outcome
and not applied twice.

PKJS has one batch in flight. Without `applied` it resends after 5 s, three
times in total, then marks the link broken: content polling pauses and the same
batch is offered again every 15 s. An `applied`, a `hello` or any `interest`
from the watch repairs the link at once. A
deferred batch is retried after 1 s; applied ones update the shadow; skipped
and rejected ones drop it so the next change is sent in full.

### Screens

- Chat list: titles, previews, unread counts, `can_send` and order update in
  place. The selected chat keeps its id and, when it moves, the selection
  follows it; a move that would happen during a gesture waits for it.
- Chat: new messages are appended; when the user is at the end (`follow`), the
  screen follows the end and the oldest of the 60 kept messages is dropped.
  Elsewhere the position is kept by message id and "New messages" marks that
  newer ones arrived. Edits and deletions apply in place.
- Reader: the text is never replaced while it is read. An edit shows "Message
  edited" with "Reload" in the menu; a deletion shows "Message deleted".
- Viewer: the item is identified by `item_message_id`. A caption edit keeps the
  image; a replaced attachment hides the pixels and shows "Photo changed" (Select
  loads the new one); a spoiler that appears hides the pixels again; a deleted
  item shows a placeholder and the viewer never jumps to a neighbour.
- Account list: polled every 60 s while it is on screen.

### Interest and leases

The watch sends `interest` when the visible view, account, list, chat, message,
media item or flags change (deduplicated by a hash), and again after `hello`.
PKJS holds a chat lease (`PUT .../interests/{viewId}`) while a chat, reader or viewer is
on screen, renews it every 30 s and releases it when the watch leaves the chat
or the app closes; a lease answered with `interest.limit_reached` only means
TDLib is not told the chat is open, polling continues.

### Images

The rendition key is the `variant` of the media answer. When the reader opens a
message whose image PKJS still holds, it asks with `known_variant`; `unchanged:
true` reuses the cached bytes, any other answer replaces them, so a cache hit
never skips the authorization check. Image chunks are cut lazily from the
cached stream and yield to every other AppMessage: after at most four sync
messages or one second one image chunk goes out, so batches keep flowing during
a download and an urgent answer waits for at most one chunk.

### Limits of a session

Nothing read from Telegram is stored on the phone or the watch: chats,
messages and images live in RAM for the session. After a Bluetooth loss the
watch keeps what it shows and marks it stale until `hello` and the next batch
confirm it; after the app is closed the next start reads everything again.
Revoking a token or logging out an account is noticed on the next poll or read;
while the phone is offline the watch cannot learn about it and keeps showing
what it had until new information arrives or the app closes. A confirmed
logout, removal or new authorization generation drops the account's content,
images, draft, leases and pending batches in PKJS and closes its screens on the
watch.

### Timeouts

| Where | Limit |
|---|---|
| PKJS `/updates` request | 8 s |
| Laravel → adapter `/updates` | 2 s |
| Laravel media request | 12 s overall, one media slot per API instance, single-flight per rendition |
| Caddy (LAN and public) | 35 s read and upstream transport write/response-header timeouts; 40 s server write timeout |
| backend-media | sources up to 4 Mpx after decoding the header; one decode above 1 Mpx at a time |

### Contract additions

- `GET .../chats/{chatId}/messages?ids=1,2` reads up to 20 messages by id
  (duplicates are dropped) from the adapter's cache or `getMessageLocally`; the
  answer has `items` and `missing`, and `partial` when TDLib did not answer in
  time. `before_message_id=N` reads the page older than `N`. `ids`,
  `before_message_id` and `cursor` exclude each other (422).
- A history item that changed after the read's fence but is no longer in the
  adapter's cache is left out and the page is `partial` with
  `fallback_reason: "read.changed"`, so a stale TDLib answer is never returned
  as fresh.
- The media answer carries `variant`, the rendition key. With
  `known_variant=<variant>` the API answers `unchanged: true` without bytes when
  that rendition is still current; access to the account and the token is
  checked again after a render, before the answer is sent.
- Accounts and `/updates` responses carry `authorization_generation`; a change means a new Telegram
  authorization and makes PKJS drop what it held for the old one.
- `send_changed` keeps `temporary_message_id` after the send settles, so a
  client can replace its pending row with the real message.

## Mutation idempotency

Message sends carry a client-generated `Idempotency-Key` scoped to the token.
Laravel stores its SHA-256 (`account_idempotency_keys` for account creation,
`message_sends.key_hash` for sends) with an HMAC of the canonical request and
forwards an `operation_id` UUID, never the raw key. The adapter binds the
operation to the account's storage and authorization generation, so it can never
be replayed into another Telegram session, and deduplicates on it for 24 hours.
Read cursors are unchanged. Idempotency and send rows expire
after seven days (`telebezel:purge-expired`). Read markers remain a later stage.
