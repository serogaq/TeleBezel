# Stage 1 acceptance record

## Automated coverage

- Laravel tests cover migrations and constraints, durable/idempotent creation,
  stale-confirmation CAS, shared account rate-limit budgets, batched snapshots,
  resumable removal, dry-run reconciliation, redacted validation, bounded
  bodies, transient identity projection, and TDLib-outage behavior against
  disposable PostgreSQL.
- Native C++ tests cover HKDF and strict key files, registry persistence and
  unsafe paths, exclusive volume ownership, three injected clients, the full
  authorization-state/action mapping, QR refresh, redacted `getMe`, the network
  barrier, proxy failure without direct fallback, logout recovery, removal,
  tombstones, and normal plus ASan/UBSan builds.
- Compose integration remains Telegram-independent, blocks TDLib egress, creates
  two real TDLib slots with synthetic API parameters, verifies discovery waits
  for reconciliation, restores them after restart, and preserves the Stage 0
  health, authentication, correlation, isolation, and secret-redaction checks.

## Operator opt-in checklist

The following scenarios require dedicated Telegram credentials/accounts and
are not claimed by credential-free CI:

- [ ] Phone, code, 2FA, and requested email branch.
- [ ] QR login and refreshed QR link.
- [ ] Two simultaneously authorized accounts.
- [ ] Graceful and forced restart preserving authorization.
- [ ] Global and per-account direct, SOCKS5, HTTP/HTTPS-only, and MTProto proxy.
- [ ] Invalid proxy proves there is no direct fallback.
- [ ] Logout online/offline followed by a new authorization.
- [ ] Local removal leaves the remote Telegram session intact.
- [ ] TDLib restart without Laravel logs reconciliation waiting, then recovers.
- [ ] Application and container logs contain no auth or proxy secrets.

Automated persistence checks enforce that PostgreSQL stores only the assigned
proxy UUID and server/port/type display metadata. The complete operational proxy
material is owned by TDLib storage.

Record the date, TDLib/API image digests, Telegram test/production environment,
and pass/fail evidence when performing this checklist. Never copy credentials,
codes, QR links, phone numbers, or proxy secrets into the record.
