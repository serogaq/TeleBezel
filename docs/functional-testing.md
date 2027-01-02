# Functional API ↔ TDLib coverage

`make functional-test` builds a **test-only** C++ executable and runs the normal
API checks plus `backend-api/tests/Integration/TelegramContractTest.php` and a
browser pass through the real `/settings` page against
a disposable PostgreSQL database. The integration suite fails if the executable
is missing; it is not silently skipped. Plain `make api-check` prints a banner
on stderr saying that the integration and browser suites were skipped, and
fails instead when `TELEBEZEL_REQUIRE_FUNCTIONAL` is set. `make check` includes it, and the required
CI `integration` job runs it whenever either backend or shared infrastructure changes.

The exercised path is:

```
Pest → Laravel HTTP kernel/middleware/requests/controllers/services/repositories
     → real authenticated HTTP → production C++ HttpServer/TdRuntime/Registry
     → FakeTransport → typed TDLib responses and updates
```

The Laravel gateway is not mocked in this suite. Each scenario gets a fresh C++
process, registry directory and database transaction. Only loopback HTTP to that
process is allowed. PostgreSQL and the encrypted registry are real. Telegram
transport responses are queued by function; every queued response must be
consumed. Unanswered requests exercise the actual broker deadline. Asynchronous
updates are polled to convergence rather than synchronized with arbitrary sleeps.
The fixture is controlled through stdin/stdout, has no control HTTP endpoint,
and is never installed in the production image. The C++ server binds an OS-assigned
port and reports it to PHP over stdout; no released-port reservation is used.
A local stress check verified 100 consecutive fixture startups and HTTP health checks.

The browser pass uses a fresh owner and the same disposable PostgreSQL database. It exercises initial access, bootstrap, account creation, login, and recovery. A loopback test proxy forwards the first account POST to Laravel, reads its accepted response, and closes the browser connection before delivery. The browser retries with the same payload and idempotency key, receives the same account ID, and renders one account. CI installs the locked test-only `agent-browser` CLI and Chromium before running `make functional-test`.

## Contract matrix

Paths in this table are relative to `/v1/telegram/accounts`. All currently
implemented operations are represented. A new operation or error contract must
add a scenario here and to the corresponding test suite.

| Operation | Successful behavior | Failure/boundary behavior |
| --- | --- | --- |
| `POST /`, `GET /`, `GET /{uuid}` | Durable creation, idempotent replay, batched snapshots, transient identity projection | Conflicting idempotency body, unavailable runtime, late revision confirmation, missing/tombstoned IDs; PostgreSQL feature tests and Compose outage tests supplement the HTTP suite |
| `GET /{uuid}/authorization`, `POST /{uuid}/authorization/actions` | Phone, code (including leading zeroes), password, email address/code, SMS/email resend, QR start/refresh and ready identity | Wrong/expired code, wrong password, flood wait, upstream failure, stale version, unsupported registration/premium states, real broker timeout and successful retry |
| `GET /{uuid}/chats` | Main/archive lists, ordering, pagination, signed 64-bit string IDs, separate accounts | Failed Telegram load with cached partial result, tampered/wrong-list/cross-account cursor, invalid limit/list/input; C++ tests page 200 chats delivered in `loadChats` batches and separate archive movement from main-list cursors |
| `GET /{uuid}/chats/{chat}` | Chat projection and automatic lease acquisition | Unknown chat, missing/invalid view UUID, out-of-range chat ID |
| `GET /{uuid}/chats/{chat}/messages` | Immediate local history projection, cursor boundary exclusion, `before_message_id` older-page anchoring, `ids=` batch lookup (`items` + `missing`), unsupported message fallback, queued network refresh | Local timeout → partial range and retry cursor; invalid/conflicting `cursor`/`before_message_id`/`ids` combinations; C++ tests cover anchor and pagination boundaries, anchor exclusion in the background refresh, and a refresh that changes nothing not growing the journal |
| `GET /{uuid}/chats/{chat}/messages/{message}` | Local fetch then memory read, sender/message string IDs, queued network refresh | Local 404 → cache miss, out-of-range message ID |
| `GET /{uuid}/chats/{chat}/messages/{message}/media` | A channel album item travels from the scripted TDLib through a real adapter download, Laravel and the renderer to a TBI1 rendition; the second request is served from the rendition cache without another download or render; `known_variant` returns `unchanged: true` without bytes when current | Spoiler without `reveal`, downloading states with `retry_after`, another token's account claims; Pest covers every state, `known_variant`, renderer refusals and outages, a rendition over the budget or for another screen, spec validation, the separate rate limit and cache eviction; C++ tests cover size choice, restrictions, album lookup, asynchronous download with backoff and the retired preview route |
| `GET /{uuid}/updates` | Incremental invalidations for chat/message changes, deletion, coalesced `unread_changed`, `media_changed`, `send_changed`, `connection_changed`, `authorization_generation`, limited pages, continuation | Invalid cursor → resync; C++ tests cover epoch/generation/account binding, tampering and bounded journal retention |
| `PUT/DELETE /{uuid}/chats/{chat}/interests/{view}` | Renewals, coalesced opens, last-reference close, idempotent delete | Principal limit, shared failed open, failed close retry; C++ tests cover lease expiry without closing a chat still referenced by another lease, and an unanswered `openChat` reported as `operation.outcome_unknown` that still produces a real `closeChat` |
| `POST /{uuid}/logout` | Durable intent, reconciliation, repeat without a new revision, `logOut` dispatch | Deferred Telegram failure, unchanged operation identity on retry; C++ broker and lifecycle tests cover unknown outcomes and interrupted operations |
| `GET/PUT /{uuid}/proxy` | Read model, real proxy application and acknowledgement | Telegram proxy failure, desired intent survives failure, compare-and-swap conflicts |
| `DELETE /{uuid}` | `destroy`/offline removal, scrubbed tombstone, repeat delete | Telegram failure/retry, no false completion, gone account never reactivated; registry-failure tests cover durability |
| `POST /{uuid}/chats/{chat}/messages`, `GET /{uuid}/sends/{operation}`, `GET /{uuid}/sends?key=` | Text and reply sent once per `Idempotency-Key` across both services, same operation on replay, lookup by `Idempotency-Key` via `sends?key=` without creating a send, `pending` settled later through `/updates`, `send_changed` delivered only to the sending token | Conflicting body for the same key, unknown key → `operation.not_found` (404), refusals mapped to safe codes (`message.send_forbidden`, `message.reply_unavailable`, `message.send_rate_limited`), a reply that cannot be kept is not sent, adapter restart turns `pending` into `unknown` that is never re-sent; C++ tests cover temporary-id replacement, fence and chat checks before sending, an unanswered `sendMessage`, forgetting operations with the session and the `can_send` hint |
| Token permissions | Device tokens read and send; maintenance tokens manage | A maintenance token reading Telegram content and a device token managing accounts both get `auth.insufficient_scope`; an account outside the token's claims is `account.not_found` |
| Internal proxy ping | Typed latency through real HTTP gateway | Telegram error → `proxy.unreachable` |
| Internal principal lease release | Token revocation and device revocation from `/settings` | UUID v7 accepted, only revoked device leases removed, revoked token rejected, another device's lease survives |
| Health/status and all 17 internal HTTP operations | Readiness, request ID propagation | Wrong bearer rejected on every operation; wrong internal token safely mapped by Laravel; Compose checks actual stopped TDLib/PostgreSQL and recovery |

`TelegramReadContractTest.php` pins the read contract case by case: an empty local
cache, the start of history, an anchor-only page, a short page that can continue, a
read deadline, a saturated refresh queue, a resync-required cursor, and an exhausted
chat list. `TdlibGatewayContractTest.php` additionally verifies all 32 documented safe error
codes, status and Retry-After propagation, and malformed/undocumented responses.
Existing feature suites cover owner bootstrap/login/recovery, token permissions and claims, the cookie session with its CSRF header, message send idempotency and retention, transactional
rollback, settings, proxy selection/failover, quick replies, device preferences,
rate limits and reconciliation. The C++ failure suite also tests content edits,
last-message edits/deletion, chat positions/read markers and unmapped clients.

## Verification and scope

The local scripted run executes the full Pest feature suite, the real
API-to-C++ HTTP integration scenarios (`TelegramContractTest.php`), the Node
settings-page and QR decoder checks, the CTest adapter suite, and the Go
`backend-media` unit/race/fuzz tests (`make media-check`). Pint, PHPStan level
10 with strict-rules, and workflow validation are part of verification. Passing
suites describe exercised scenarios, **not a claim of 100% line or branch
coverage**.

The existing `make integration-test` remains a separate deployment-level check:
real API/Octane and native TDLib images, PostgreSQL, isolated networks and no
Telegram egress. It verifies startup, outages, restart/reconciliation, persistence
and log redaction. The scripted suite supplies deterministic Telegram success and
failure behavior that this account-free native run cannot produce.

Real Telegram account authorization and live Telegram network behavior are
excluded from the automated suites. No real phone number, Telegram credentials
or account is required by either of them.

## Offline restart check

`make offline-restart-test` runs `tests/integration/offline_restart.sh`, which is
the one check that needs a real authorized Telegram account, so it is deliberate
and is not part of `make check`. Against a Compose stack you control it warms an
ordinary chat and a channel while Telegram is reachable, stops the runtime,
disconnects `tdlib-egress`, starts the runtime again on the same volume and the
same master key, reconciles, and then reads the same history through the public
API. It asserts that the previously downloaded messages come back well inside the
local deadline rather than after a network fallback, that history which was never
downloaded is reported instead of invented, that restoring the network refreshes
without another restart, and that a logout followed by a new authorization does
not expose the old cache. The script names the environment variables it needs and
refuses to run without them.

## Watch send path

`npm test` in `app/` runs `tests/e2e/send_path.js`: PKJS against the mock API,
with every AppMessage decoded by the C decoder. It covers a lost HTTP answer
repeated with the same key, 403 and 429 answers, a refused reply, a late result
through `/updates` after the compose screens closed, and PKJS restarting with a
send still open. `make app-emulator-check` walks the same path on the emulator
(see `app/README.md`); dictation itself cannot be exercised there and is part of
the manual acceptance.

## Watch read contract

`TelegramContractTest` also records the shape of a real chat-list page and a
history page with Cyrillic, emoji, a sender name and a captioned photo, and
compares it with `tests/contracts/read-api/`. After an intentional contract
change, run `TELEBEZEL_UPDATE_CONTRACTS=1 make functional-test` and commit the
rewritten fixtures together with the PKJS change that consumes them.
