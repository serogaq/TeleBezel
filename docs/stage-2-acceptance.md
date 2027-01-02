# Stage 2 acceptance record

Date: 2026-09-21

## Automated results

- Laravel migrations apply on disposable PostgreSQL 18.
- Laravel feature suite covers API foundations plus owner bootstrap, manual device-token issuance, encrypted configuration persistence, reconciliation, lifecycle, and rate limits.
- Pint and PHPStan pass.
- TDLib adapter Release build passes both C++ test executables. Runtime tests cover account reconciliation, projections, replay cursor creation, and interest open/close behavior.
- Pebble C and PKJS tests, generation check, and lint pass.
- Compose renders successfully and the network/volume/secret boundary assertions include the dedicated scheduler.

## Manual gates

The following require deployment credentials or physical devices and are not claimed by local automation:

- public ACME and private-LAN CA flows in Android/iOS Pebble WebViews;
- phone/code/email/2FA/QR against real Telegram accounts;
- edit/delete delivery for open and expired-lease channels and supergroups;
- read-marker observation without another client acting;
- backup restore into an isolated instance with Telegram egress blocked;
- complete physical-watch setup with a manually issued device token.

These items must be recorded as pass/fail for a release candidate. TLS verification and TDLib read side effects must not be weakened to make a manual gate pass.

## Contract notes

Telegram data is never copied into PostgreSQL. History/list/update cursors are signed and bound to account storage identity and authorization generation; update cursors additionally bind the runtime epoch. History reads do not call `viewMessages`, `openMessageContent`, or any read-marker API. `stale`, `partial`, `has_more`, `retry_cursor`, and `updates_cursor` describe independently what the adapter actually knows.
