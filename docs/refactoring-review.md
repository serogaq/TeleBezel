# Refactoring completion review

Reviewed against the original architecture request and the follow-up requirements
for code style, tests, static analysis, cache keys and test doubles.

| Scope | Implementation | Evidence |
| --- | --- | --- |
| Thin HTTP and CLI adapters | Controllers use application services. Model access and SQL stay in repositories or the migration infrastructure command. | Pest architecture rules; source audit of controllers, middleware and services. |
| Business rules and persistence | Owner bootstrap/login/recovery, session expiry, account transitions and proxy/quick-reply limits live in services. `TransactionManager` lets services coordinate atomic work without depending on DB facades. Repositories retain locking, compare-and-swap, mapping and persistence constraints. | Owner rollback/recovery tests; account policy unit tests; real PostgreSQL persistence tests. |
| Requests and responses | FormRequests own input validation; typed input access and DTOs cross application boundaries. Resource classes declare response fields. Middleware errors use the centralized exception renderer. | API feature tests including malformed/oversized input and nested field redaction. |
| Cache keys | Reconciliation, proxy-monitor and rate-limit keys have separate key factories; their existing string values are preserved. | Production and test call sites use the same factories. Laravel retains ownership of its internal keys. |
| Initial migration history | Retired tables and columns are removed from original create migrations. Follow-up change/drop migrations are deleted. The proxy foreign key is added only after its referenced table exists. | Disposable PostgreSQL: fresh installation, full rollback, reinstallation, constraints and missing-retired-schema assertions. |
| PHP tooling | Pint, Pest, PHPStan level 10 and strict-rules are wired into Composer, `make api-check` and CI. PHPUnit-style test classes were converted to Pest. | Full API check. A documented narrow Larastan forwarding incompatibility is excluded only for Eloquent forwarded methods in repositories; no baseline of application errors is used. |
| C++ boundaries | `TdRuntime` composes lifecycle, authorization, proxy, read, lease, cursor and journal components. `RuntimeContext` was removed. `AccountStore` owns account synchronization; the broker owns request queues and its mutex; the engine owns the receive thread. Dependencies are explicit. | Production and test targets compile the same libraries. CTest and sanitizer runs. |
| Typed internal commands | Account identity/revision/configuration and authorization commands are parsed at the facade. Authorization actions and activation modes use enums. TDLib wire objects and JSON projections remain at transport/serialization boundaries. | Invalid-command tests, including wrong types, invalid generation and oversized credentials ID. |
| Failure handling | Completion is acknowledged only after durable persistence. Failed sends release capacity; wrong-client and late replies cannot complete another request. Shutdown completes waiters. Reconciliation records failure/backoff instead of reporting failed provisioning as success. | Fault-injected registry/transport tests, recovery tests, broker capacity/correlation tests and scheduler tests. |
| Practical doubles | PHP gateway and monotonic-clock fakes; C++ transport and registry fakes; framework array cache and repository interface mocks where sufficient. | Unexpected PHP HTTP calls are prohibited. PostgreSQL and native TDLib integration checks are retained. |
| Pebble and settings code | Watch status-session behavior has explicit timer/send/render ports. Browser settings API/activity handling is separate from the UI. | Host C tests, PKJS tests, browser logic tests and the emery and gabbro PBW build. |
| CI | API tools and all C++ test executables run in CI. C++ sources are included in analysis; sanitizer tests include failure scenarios. Container build and scheduled checks include new targets. | actionlint, zizmor and workflow unit tests. |
| End-to-end behavior | Isolated Compose stack uses fresh API/TDLib images and PostgreSQL, with a test ingress on the existing pinned Caddy image. Application networks remain internal. | Health/readiness, account idempotency, rate limits, token revocation, dependency outages, offline discovery/reconciliation, container recreation, persistence and log-secret checks. |

## Dead-code audit

The review covered production PHP classes and methods, route/controller/service
bindings, console discovery, migrations, templates/assets, Pebble module imports,
generated-code consumers and C++ declarations/build targets. Reference searches
were cross-checked with framework entry points and tests; naming alone was not
used to remove dynamically discovered code.

Removed unused scaffold assets/views, unused resource collection helpers,
`Input::nullableInteger`, the temporary generic payload bridge, superseded
monolithic runtime code and the shared context header. Retained Laravel lifecycle
hooks, console commands, generated protocol/localization files and test doubles:
these have framework/build/test entry points. No additional unreferenced
production code was identified in this review. This is a source-and-test audit,
not a claim of exhaustive dynamic reachability analysis.

## Verification boundary

Automated testing now combines the native Compose run (Telegram egress disabled)
with real Laravel-to-C++ HTTP scenarios using scripted typed Telegram replies.
Phone/2FA/email/QR success, errors, reads, updates, leases and lifecycle failures
are covered without an account. See [the functional coverage matrix](functional-testing.md).
Live Telegram account authorization remains explicitly excluded.

GoogleTest/GoogleMock replaces the custom C++ test runners. CI runs separate
ASan/UBSan, TSan and standalone LSan modes, plus clang-tidy, clang-format and
cppcheck. The Linux Docker quality target provides the same sanitizer checks
on macOS hosts without relying on Apple LeakSanitizer support. CI configuration was
validated locally; no remote workflow run or Git push was performed.

The rewritten migrations are for a first installation, as requested. They are
not an upgrade path for an existing deployed database; runtime startup still
never migrates or deletes application data automatically.
