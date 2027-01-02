# Stage 3 acceptance record

Scope: a read-only Pebble client. The user picks an account, opens the main or
archive chat list, reads a conversation, loads older messages and opens a message
in full. Sending, media, `/updates`-driven sync and offline storage are later
stages.

## Automated checks without Telegram

| Check | Command | Covers |
|---|---|---|
| Host C tests | `npm test` in `app/` (`tests/c.js`) | connection status controller (`connecting` polls every 2 s up to 14 s, `updating` polls at 2.5/2.75/3… s up to 20 s, state changes restart the window, `ready` reloads the list once, "Refresh", pause without focus), `summary`/`status`/`prefs` records, "updated ago" formatting, request layer (chunks, out-of-order chunks, outbox queue, immediate send failures), record codec against shared golden vectors, bootstrap routing, chat paging and resync, history paging (`partial` → retry, exhausted + refresh recheck, cursor loss, stale answers after switching chat or account, newest-page merge, eviction and position), full-text chunks, formatting. Built with ASan and UBSan. |
| PKJS tests | `npm test` (`tests/run.js`) | text normalization and UTF-8 truncation (Cyrillic, emoji, ZWJ, skin tones, flags, lone surrogates, 4096-character messages), codec, transport ACK/NACK and cancellation, read service (cursors, retries, rate limits, leases, cancellation, settings reset, token never sent to the watch), `events` cursor and resync, `summary` with the last known proxy flag, `saved` chat flag, hidden archive and unread mode settings, contract fixtures. |
| End-to-end without a watch | `npm test` (`tests/e2e/read_path.js`) | real PKJS modules over real HTTP against `tests/e2e/mock_api.js`; every AppMessage payload is decoded again by the watch's C decoder. Bootstrap, 26 chats over three pages, archive, 70 messages over four pages, full text of a 2 KB message, account needing sign-in, transient `service.busy`, `429` with `Retry-After`, a superseded chat answer, lease release, revoked token; unread counters and Saved Messages in the summary, and a `/updates` sequence `connecting → updating → ready` with the cursor carried forward. |
| Backend adapter | `make tdlib-check` | caption and content-kind projection, chat list refusing unauthorized accounts, sender names in chat previews, unmuted unread counters per list (reset with the session), the Saved Messages flag, the connection state in `/updates`. |
| Functional contract | `make functional-test` | Laravel → real C++ HTTP → fake Telegram: new content fields, `409` for unauthorized chat lists, `unread`, `is_saved_messages`, `status: {connection, proxy}`, and the shape of real chat, history and updates responses against `tests/contracts/read-api/`. |
| Package | `make app-build` | four-platform PBW, message keys, localized strings. |

## Emulator checks

`make app-build && make app-emulator-check PLATFORM=<platform>` walks accounts,
chats, history, reader, older pages, archive, an account that needs sign-in and a
Bluetooth drop against the mock API. The mock reports `connecting → updating →
ready` first; a second run with Telegram stuck in `connecting` behind a proxy
and the archive hidden shows the connection error and the unread counter in
message mode. Screenshots land in
`app/build/emulator/<platform>/`. Run it for `diorite`, `flint`, `emery` and `gabbro`,
with the emulator language set to English and to Russian.

Observed on 2026-09-23 with SDK 4.33.1:

- The full read path works on emery, gabbro, diorite and flint. Heap left after start-up
  on diorite: about 19 KB.
- The emulator firmware fonts have no Cyrillic glyphs until a language pack is
  installed. Rebble's official `ru_RU` pack for firmware 4.0.0 (the same file is
  published for every hardware) installs on all four emulators with
  `make app-qemu LANG_PACK=ru` and renders Cyrillic; emoji stay missing-glyph
  boxes. On diorite the system locale also switched to Russian.
- `pebble screenshot`, `emu-button` and `emu-bt-connection` first handshake
  with the watch over the emulated Bluetooth link. On diorite and flint that
  handshake times out while the app is exchanging AppMessages and always while
  Bluetooth is off. The walk therefore drives the emulator through
  `tests/emulator/control.py`: buttons and the Bluetooth switch go straight to
  QEMU through pypkjs, and screenshots come from the QEMU monitor. QEMU's
  screen dump follows the emulated backlight, so the script scales it back so
  that the brightest pixel is white.
- The app stack on flint is small: opening a chat overflowed it even before
  Stage 3 changes. Windows are now reloaded from a zero-delay timer instead of
  inside the AppMessage callback, `init` no longer stays inlined in `main`, and
  drawing uses static text buffers. The QEMU debug console (the `serial` port in
  `pb-emulator.json`) prints `Stack overflow [task: App <TeleBezel>]` if it
  happens again.
- The emulated Bluetooth drop reaches the app only on diorite, which shows "No
  connection to the phone"; the emulator does not restore the link within 15 s,
  so recovery is checked on hardware.
- The emulator has no touch input. Touch is checked on hardware only.
- The chat list top bar: on emery, diorite and flint a dark strip with "updated",
  status + clock and unread count, icons scaled to the digit height and aligned
  with it; on gabbro the same items without a strip, every icon and letter
  placed on its own against the top edge of the screen (the clock at the top,
  the side groups pushed toward the edges), visible when the list is scrolled
  to the top.

## Manual checks on a phone and a real watch

Record the date, app/API/adapter versions, phone OS and watch model. Never record
tokens or Telegram credentials.

- [ ] Android and iOS with at least one rectangular and one round watch; a touch
      watch (Pebble Time 2 or Round 2) if available.
- [ ] Cyrillic, emoji and missing glyphs in chat titles, previews and messages.
- [ ] Two real accounts: default account opens directly; the other is reachable
      from the account list; switching does not mix chats.
- [ ] Private chats, groups, supergroups and channels; photos, voice messages,
      stickers and files with and without captions.
- [ ] A long conversation read back to "Start of history", including a chat not
      opened since sign-in (empty local cache, "Loading from Telegram…").
- [ ] A 4096-character message opens in full on emery/gabbro and ends with
      "Continued on the phone" on diorite/flint.
- [ ] Phone Bluetooth off, phone offline, backend stopped, Clay settings changed
      while a chat is open, device token revoked, account logged out on the
      server: every case shows an explanation and recovers or returns to a
      sensible screen without endless loading.
- [ ] Default account changed from the phone settings page opens directly on
      the watch after saving; clearing it brings back the account list.
- [ ] Unread counters do not change from reading on the watch.
- [ ] The top bar counter matches the Telegram app for unmuted chats (or
      messages) of the open list; "Show archive" off hides the archive row.
- [ ] Saved Messages is named and marked with a bookmark.
- [ ] Phone offline or a blocked Telegram DC: "Can't connect to Telegram" appears
      after about 14 s with the proxy hint; "Refresh" polls again; after
      reconnection the status turns to a check mark and the list reloads.
- [ ] Time to first chat list and to a 20-message page over real Bluetooth.
- [ ] Touch watch: the full path by swipes and taps only, and by buttons only.

## Known limits

- Edits and deletions of older loaded messages appear after reopening the chat;
  `/updates` is Stage 6.
- Text formatting (entities), replies, forwards and forum topics are not shown.
