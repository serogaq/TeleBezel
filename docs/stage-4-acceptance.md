# Stage 4 acceptance record

Scope: replies and new messages from the watch with Pebble Dictation or quick
replies, a review page, idempotent sends with an honest result, notification
cards, one token model with device and maintenance permissions, and a static
memory budget for the watch app. Supported watches: emery and gabbro.

## Automated checks without Telegram

| Check | Command | Covers |
|---|---|---|
| Host C tests | `npm test` in `app/` (`tests/c.js`) | compose controller (the target never changes when the chat or account changes, a late answer for another draft is ignored, a double Select sends once, the length limit refuses instead of cutting), send tracker (phases, restored sends, push records, check and retry), notifications (priorities, info expiry, focus, replacement), codec vectors for the new records, parse of signed 64-bit ids at both limits. Built with ASan and UBSan. |
| PKJS tests | `npm test` (`tests/compose_test.js` and the rest) | drafts from dictation and templates, template revision checks, one `Idempotency-Key` per draft and attempt, a lost answer repeated with the same key at most three times within 20 s, `unknown` never re-sent, refusals as results (`403 message.send_forbidden` is not a token problem), rate limits with `Retry-After`, tracking through `/updates` with backoff, push records, sends restored after a PKJS restart, reset on a new server or token. |
| End-to-end without a watch | `npm test` (`tests/e2e/send_path.js`) | real PKJS over real HTTP against the mock API, every AppMessage decoded by the C decoder: template and dictation sends, reply, lost response, 403, 429, refused reply, late result after leaving the screen, restart with an open send. |
| Backend adapter | `make tdlib-check` | `MessageSendTest`: temporary id replacement, late resolution without a second send, replies that cannot be kept, safe refusal codes, fence and chat checks, an unanswered `sendMessage`, operations forgotten with the session, `can_send`, `connection_changed`. |
| API | `make api-check` | token permissions and claims, cookie session with CSRF, idempotency and conflicts, retention, architecture rules. |
| Functional contract | `make functional-test` | Laravel → real C++ → fake Telegram: sends and replies exactly once per key, refusals, a pending send settled through `/updates` for its owner only, a restart turning `pending` into `unknown` that is never re-sent. |
| Package | `make app-build` | emery and gabbro PBW, message keys appended only, localized strings in resources, PBLAPP header, static footprint at most 58 KiB. |

## Emulator checks

`make app-emulator-check PLATFORM=<emery|gabbro>` builds with `TB_DIAG=1`,
walks the Stage 3 read path and the send path, saves screenshots in
`app/build/emulator/<platform>/` and `.../send/`, and writes
`diag-summary.json`. It fails on a stack overflow or app fault, free heap under
16 KiB, or stack depth more than 25 % above `tests/emulator/diag-baseline.json`.

Observed on 2026-09-24 with SDK 4.33.1, English system language:

- The whole send path works on emery and gabbro: quick reply, review, "Sent"
  closing by itself, reply from the message menu with the quoted text, a pending
  send that is left and settles later as a "Sent" card, a refused send ("No
  permission to write here" without "Send again"), history pull by a quick
  double Down.
- Static image (release): emery 48,024 B, gabbro 49,996 B. Diagnostic build:
  about 1 KB more. Lowest free heap during the walk: emery 42,404 B, gabbro
  40,456 B. Deepest measured stack: 909 B on both.
- LTO had silently dropped the PBLAPP header (`__pbl_app_info`), so the PBW
  could not be installed; the linker now keeps the symbol and
  `validate_pbw.py` checks the header, name and UUID.
- In QEMU `dictation_session_create` succeeds and the system dictation screen
  opens; Back cancels it and returns to the compose menu. The firmware logs
  `Timer 0 does not exist` when it closes; the app's timers are not involved.
  Speech recognition itself is checked on hardware.
- `pebble logs` loses its connection when the emulated Bluetooth is switched
  off, so the diagnostics of the read path stop at that step.
- On gabbro the reader and review pages are now centred and start lower, and
  the history card sits inside the circle.
- Russian was not checked in this run: the emulator needs the `ru_RU` language
  pack (`make app-qemu LANG_PACK=ru` downloads it).

## Manual acceptance on hardware

Record the watch, phone, companion app and their versions for every row.

- [ ] Plain message and reply, by quick reply and by dictation; in Telegram the
  reply is linked to the original message.
- [ ] Two accounts; switching chat while "Sending…" does not change the target.
- [ ] A lost response produces exactly one message; pressing Select again does
  not send a second one.
- [ ] Closing the app while sending: on the next start a card shows the result.
- [ ] Refusals: channel or group without rights, deleted original message, slow
  mode or flood wait, revoked token, account that needs sign-in.
- [ ] A late result arrives without a duplicate in the history.
- [ ] Stage 3 reading and paging without regressions; connection problems show
  as a card instead of the old info row.
- [ ] Dictation matrix: emery and gabbro × Core Devices Pebble app on Android
  and iOS × Russian and English × errors (no speech, no phone network,
  dictation off); also Cyrillic, line breaks and a text over the limit.

## Guarantees

- "Sent" means Telegram confirmed the message, not that it was read.
- Repeating with the same key does not create a duplicate while the PostgreSQL
  row (7 days) and the adapter's runtime incarnation live. After an adapter
  restart the result becomes `unknown`; TDLib may still deliver that message
  from its binlog, so an automatic retry is forbidden. The user sees the sent or
  pending message in the history and decides.
- Cancelling after the send reached TDLib does not cancel it.
- A reply either keeps its link or is not sent; the rare case where TDLib drops
  the link is reported as "Sent without the reply link".
