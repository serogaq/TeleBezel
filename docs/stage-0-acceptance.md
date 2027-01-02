# Stage 0 acceptance record

Local, repeatable checks:

```sh
make app-build
make app-check
make api-check
make tdlib-check
make workflow-audit
make compose-config
make image-smoke COMPONENT=backend-api
make image-smoke COMPONENT=backend-tdlib
make integration-test
make toolchain-check
```

`toolchain-check` intentionally fails on version drift. For example, an
installed Composer 2.10.2 is rejected while `toolchain.env` pins 2.10.3;
update the local toolchain rather than weakening the exact-version check.

`api-check` creates a disposable PostgreSQL database and verifies its identity
before `migrate:fresh`; it does not touch a local `.env` database. `integration-test`
uses synthetic secrets, one real FrankenPHP worker, both application images,
PostgreSQL, and disposable named volumes. It tests both clients, rate-limit and
revocation isolation, dependency outages/recovery, volume recreation, structured
logs, and secret redaction. Image smoke verifies non-root/read-only properties,
version labels, TDLib authorization, and process shutdown.

Before accepting a release, run the same checks on native Ubuntu amd64 and
arm64 GitHub runners, including actionlint/zizmor, C++ sanitizers/clang-tidy,
multi-architecture digest smoke, Trivy, SBOM and attestation verification. Use
the CI `ci-gate` on an actual main push; only a successful full-suite main run
on the exact SHA is eligible for a release tag. Exercise candidate failure and
partial promotion recovery against a disposable registry before first GHCR
publication. Never perform a real GHCR or RePebble publication as a test run.

For Pebble, inspect a rectangular and a round platform in both English and
Russian. Exercise configuration save, connected, unauthorized, unavailable,
not-ready, lost response, stale response, close/reopen, and transport failure.
Use `make app-qemu PLATFORM=emery` and `make app-qemu PLATFORM=gabbro` for the
emulator passes. After configuring a phone's developer connection, use
`make app-install IP=phone-ip` for the physical-watch pass. These targets
require an existing PBW from `make app-build` and do not rebuild it.
Automated C/PKJS tests cover the protocol and lifecycle; screenshots from an
English emulator alone do not establish every manual outcome. RePebble staging
requires pre-existing credentials and a real app-store draft; the guarded
publisher must be confirmed against the live service before first release.

The component tag workflows intentionally refuse a 0.1.0 app-store release:
first app publication requires reviewed metadata/screenshots and version 1.0.0
or later. Production migrations are explicit one-shot jobs protected by a
PostgreSQL advisory lock; container startup never runs them.
