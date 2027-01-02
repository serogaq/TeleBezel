# Development

Pinned versions are in `toolchain.env`. The local Makefile detects Homebrew PHP
8.5 and a matching Node installation managed by `mise`; CI consumes the same
pins. Useful targets:

```sh
make toolchain-check
make app-check
make api-check
make tdlib-check
make secrets-init compose-build integration-test
```

API tests intentionally require PostgreSQL. The C++ build intentionally compiles
and initializes official TDLib. Do not replace either test with an SQLite or
mock-only success path.

`make api-check` creates a disposable PostgreSQL container bound to a random
loopback port and removes it afterward. It never tests against the persistent
Compose database.

From `backend-api`, run `composer format` to apply ECS first, then Pint.
ECS enables only `ArrayListItemNewlineFixer` and
`ArrayOpenerAndCloserNewlineFixer` in `ecs.php`; Pint handles the remaining
Laravel style, including indentation and trailing commas. `composer lint`
checks the same sequence without changes. `composer check`, `make api-check`
and the API CI job all use this shared lint command.

The TeleBezel adapter uses C++20. The pinned TDLib source is isolated at C++17
because its UTF-8 literals are not currently `char8_t`-clean under Apple Clang;
do not patch vendored source or lower the adapter's language level.

Stage 1 runtime tests inject a synthetic transport through the production
transport boundary; no production fake mode exists. They exercise multiple
client IDs, reconciliation, registry persistence, HKDF, and removal without
Telegram egress. CI also builds these tests with ASan/UBSan and includes every
new adapter source in clang-tidy. The settings page renders the Telegram QR
login code locally from `public/assets/settings-qr.js`; the login token is never
sent to a third-party image service, and `tests/Js/SettingsQrTest.js` decodes the
generated matrix back to the link it encodes. Real phone/2FA/email/QR, proxy, logout, and
session-recovery acceptance remains opt-in because it needs operator-provided
Telegram credentials and an isolated account.

## Architecture and test doubles

HTTP controllers consume validated FormRequests, call application services and
return explicit resources. Services depend on repository and TDLib contracts;
Eloquent and database queries belong to repositories. HTTP TDLib adapters live
in `app/Infrastructure/Tdlib`. Architecture tests enforce these boundaries.
Error middleware throws `ApiException`; Laravel's exception renderer produces
`ErrorResource`. Never construct separate error envelopes in middleware.

Application cache and rate-limit keys live in `app/Cache`, grouped by purpose:
`ReconciliationCacheKeys`, `ProxyCacheKeys`, and `RateLimitCacheKeys`. Pass the
phase, budget, or principal ID to their methods instead of copying key strings.
Framework-generated scheduler, session and named-throttle keys remain owned by
Laravel. Keep key values stable when refactoring to preserve locks and budgets.

`tests/Fakes/FakeTdlibGateway` implements the production gateway contract. Queue
responses, exceptions or callbacks per operation; bind it with
`$this->app->instance(TdlibGateway::class, $fake)`. Unexpected calls fail, calls
are recorded, and `assertDrained()` detects missing operations. Use repository
interface mocks for small service tests; retain real PostgreSQL tests for
transactions, constraints, idempotency and compare-and-swap behavior. The
framework's array cache store is sufficient for isolated lock tests. Real
PostgreSQL cache locks are tested separately, outside test transactions.

`MonotonicClock` controls reconciliation's elapsed-time budget independently of
wall-clock timestamps. `FakeMonotonicClock` advances deadlines without sleeping;
Laravel's time travel controls persisted retry timestamps. No mutable test state
is installed in production singletons.

C++ runtime tests inject `TdTransport` and `AccountRegistry`. Reusable test-only
`FakeTransport` and `FakeRegistry` support transport failures and failed atomic
manifest writes. Tests cover failed sends without exhausting request capacity,
timeouts, shutdown rejection, persistence before activation, failed completion
and retry, and offline discovery after restart. Filesystem/encryption tests still
exercise the real registry. All three CTest executables run in normal builds,
container builds and sanitizer CI. On macOS use `ASAN_OPTIONS=detect_leaks=0`;
Linux CI also enables leak detection.

`make api-check` runs Pint, PHPStan level 10 with strict rules, Pest and browser
logic tests, then validates fresh migrations, full rollback and reapplication
against its disposable database. Test doubles are also checked by PHPStan.
Pebble controllers (request layer, session, chats, history, full text,
compose, send tracker, notifications) are
plain C with injected send, timer, clock and render ports; `tests/c.js` builds
them on the host with ASan and UBSan. PKJS modules are tested with fake XHR and
Pebble objects, the backend-produced fixtures in `tests/contracts/read-api/`, and
an end-to-end run over real HTTP against `app/tests/e2e/mock_api.js` whose
AppMessage payloads are decoded again by the watch's C decoder. `make app-check`
runs all of them, builds emery and gabbro and checks the static footprint
budget; `make app-emulator-check PLATFORM=emery` walks the read, send, media
and sync paths in QEMU with a `TB_DIAG` build and checks heap and stack against
`tests/emulator/diag-baseline.json`. The sync path changes the mock's data
through `POST /__mock/control`. The scripts put `tests/emulator/pypkjs` on
`PYTHONPATH`, so the emulated phone waits for an old PKJS runtime to stop
before starting a new one (pypkjs otherwise aborts in V8 when Bluetooth returns
while timers are pending); `make app-emulator-check` restarts the emulator so
the patch is loaded. Watch memory rules are in `app/README.md`.

Owner-access transactions are coordinated by `TransactionManager`. Its database
adapter retries deadlocks; services pass scalar/DTO data to repository methods
and perform no network calls inside these transactions. Bootstrap uses a
transaction-scoped PostgreSQL advisory lock to serialize the initial missing-row
case as well as later credential changes. Repository interfaces remain mockable.

`AccountStatePolicy` owns account transitions and snapshot projection. The
repository applies its changes to a locked record; stale generation/revision/
configuration acknowledgements produce no changes. Account deletion scrubs the
record before soft deletion and cannot be reversed by a late acknowledgement.

The C++ request broker has independent request storage and synchronization;
account components only share `AccountStore`. Lock order is account store →
request broker when both are needed; the broker never calls into account code.
Awaiting a response holds neither lock. Transport `send` enqueues work and must
not synchronously reenter the broker. `RuntimeEngine` owns its receive thread.
`AccountCommand` and `AuthorizationCommand` parse the private JSON contract once
at the public facade before lifecycle or authorization state is mutated.

The full scope and verification boundaries are recorded in
[`refactoring-review.md`](refactoring-review.md).

### Media service

`backend-media` is Go (`GO_VERSION` in `toolchain.env`) with no third-party
modules. `make media-check` runs `go vet`, staticcheck, govulncheck, the tests
with the race detector (including the shared TBI1 vectors in
`tests/contracts/media`), ten-second fuzz runs of the decoder and the pipeline
and the render benchmark. Without a local Go or without access to the Go module
proxy run `make media-check MEDIA_DOCKER=1`, which uses the pinned build image.
`make media-samples MEDIA_SAMPLES="a.jpg b.jpg"` renders JPEG files the way
emery and gabbro show them into `app/build/media-samples.png` for a visual
check; `go run ./cmd/media-samples -vectors ../tests/contracts/media` rewrites
the Go contract vectors that the watch decoder tests read.

### Complete API ↔ TDLib functional scenarios

Run `make functional-test` for the real authenticated HTTP contract with scripted
Telegram responses. It builds the test-only C++ fixture and runs the regular API
checks plus the Pest integration suite using disposable PostgreSQL. No Telegram
account or credentials are needed. The required integration CI job runs this
command before the separate native Compose check. See
[functional-testing.md](functional-testing.md) for the operation/error matrix and
the distinction between deterministic transport tests and native deployment tests.

### C++ test and analysis commands

GoogleTest/GoogleMock 1.18.0 is pinned by commit and archive SHA256 in the CMake
lockfile and fetched only when `TELEBEZEL_BUILD_TESTS=ON`. CTest discovers each
`TEST`, `TEST_F` and `TEST_P` independently. Stateful Telegram/registry fakes
remain reusable for asynchronous integration scenarios; `StrictMock` checks
broker transport calls and exceptions. Test fixtures isolate their temporary
storage and restore environment changes.

- `make tdlib-check`: clang-format, build with `-Wall -Wextra -Wpedantic -Werror`, GoogleTest.
- `make tdlib-analysis`: clang-tidy (warnings fail) and cppcheck (findings fail)
  on every production translation unit and project headers, using the compilation
  database. Two narrow cppcheck suppressions cover an unresolved `number_float_t`
  alias and a by-value lexer position snapshot in third-party nlohmann JSON;
  application findings fail.
- `make tdlib-sanitizers`: separate ASan/UBSan, TSan and standalone LSan runs on
  Linux. Sanitizer instrumentation covers TeleBezel and GoogleTest/GoogleMock;
  vendored TDLib is compiled normally. No suppression file hides application races.
- `make tdlib-linux-check`: isolated Docker quality target for the above Linux
  checks, including LSan on macOS hosts whose Apple Clang does not support it.

`TELEBEZEL_SANITIZER=none|address|thread|leak` selects one instrumentation mode.
TSan is never combined with ASan/LSan. Sanitizer builds retain debug symbols and
frame pointers and use `-O0`; checks exit nonzero on findings. This avoids GCC 14
`std::regex` optimization diagnostics while retaining strict compiler warnings. Normal builds explicitly reset
the mode to `none` when reusing a build directory. CI and the scheduled security
workflow run the same analysis and sanitizer scripts. Production images copy
only the service executable, never GoogleTest binaries or the scripted HTTP fixture.

The macOS sanitizer and analyzer runs do not replace the Linux ones: glibc code
paths (for example httplib's `getaddrinfo_a` resolver) and the CI clang-tidy only
exist there. Run `make tdlib-linux-check` before pushing C++ changes.

### TDLib build cache

Compiling TDLib dominates every C++ build, so it is cached everywhere:

- Every local `make` target (`tdlib-check`, `functional-test`, `tdlib-analysis`,
  `tdlib-sanitizers`) reuses `backend-tdlib/build`. The build type defaults to
  `RelWithDebInfo` when a target does not pass one, so switching between targets
  never reconfigures TDLib, and sanitizer modes instrument only TeleBezel and
  GoogleTest.
- TDLib enables `ccache` itself when it is on `PATH`. Install it
  (`brew install ccache` or `apt install ccache`) so that `make clean`, a new
  build directory or a dependency bump reuses compiled objects from
  `~/.cache/ccache` (`~/Library/Caches/ccache` on macOS).
- Docker builds (`make compose-build`, `make integration-test`,
  `make tdlib-linux-check`, `make image-smoke`) keep the build directory and
  ccache in BuildKit cache mounts shared by every stage of `backend-tdlib/Dockerfile`.
- In CI each TDLib build variant (native gcc/clang, Debug analysis, scheduled,
  and the amd64/arm64 images) has one ccache entry keyed only by the TDLib
  inputs: `backend-tdlib/cmake/**`, `toolchain.env` and, for images, the
  Dockerfile. TDLib is built in a separate step and its cache is saved as soon
  as that step succeeds, even if later tests fail; adapter changes do not create
  new entries. The integration job restores the native gcc entry, whose compile
  commands it shares.
