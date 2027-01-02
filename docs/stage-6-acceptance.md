# Stage 6 acceptance record

Scope: near-realtime screens and recovery. While TeleBezel is open, the chat
list, a chat, the reader and the photo viewer converge to Telegram without a
manual refresh; after a Bluetooth gap, a PKJS restart or a backend restart the
app returns to a consistent state, never mixes accounts and never repeats a
send by itself. Supported watches: emery and gabbro.

## What the user sees

| Screen | Behaviour |
|---|---|
| Chat list | Titles, previews, unread counters, `can_send` and order update in place; the selected chat keeps its id and position; changes made while the list was hidden appear when it is shown again. |
| Chat at the end | New messages are appended and followed; the oldest of the 60 kept messages is dropped. Edits and deletions apply in place. |
| Older history | The position is kept by message id; "New messages" marks newer ones. Older pages are anchored on the oldest message held (`before_message_id`). |
| Reader | The text never changes under the reader; "Message edited" (next to the date and at the end) with Reload in the menu, "Message deleted". |
| Photo, album | A caption edit keeps the image; a replaced attachment hides the pixels and shows "Photo [Changed]", Select loads the new one. |
| Status | A warning icon in the status bar while the screen is not confirmed fresh; nothing on screen is cleared. |
| Sends | Results arrive once, also across gaps; an `unknown` send is never posted again. |

## Automated checks without Telegram

| Check | Command | Covers |
|---|---|---|
| Host C tests | `npm test` in `app/` (`tests/c.js`) | `sync.c`: duplicate and repeated sequences, `deferred`/`rejected`/`skipped`, `chat_at` moves, removal of the selected chat, the 60-message cap while following, all-or-nothing application, a batch from another PKJS instance starting a handshake; session handshake with instance and batch; connection windows; media rebind and invalidation; codec vectors for `batch`, `chat_at`, `remove`, `invalidate` and the new `status`. ASan and UBSan. |
| PKJS tests | `npm test` (`sync_test.js` and the rest) | Adaptive tempo (2/5/15/30 s, slow on the account list), `has_more` paging with yield, backoff with jitter and `Retry-After`, dirty-set overflow, read spacing and budget, shadows and diffs, the ACK window and broken-link probing, repair on any watch message, instance restarts, account loss (logout, removal, new authorization generation) forgetting cursors, shadows, drafts and receipts once, the instance range of a signed AppMessage integer, the transport watchdog for lost AppMessage callbacks, lazy image chunks and lane fairness, send receipts until ACK, lookup by key without a POST, `send_queue_full` and `storage_unavailable`, the prepared draft, the PKJS announcement on start, Clay saves (full reset vs preferences only). |
| End-to-end without a watch | `npm test` (`tests/e2e/*.js`) | `sync_path.js`: mock API with a journal → real PKJS → real C decoder and controllers (`tests/watch_replay.c`): an unchanged account sends nothing, renames and new messages reorder the list without losing or duplicating chats, history add/edit/delete, an edit of an older message read by id, an older page anchored by `before_message_id`, the chat list catching up after being hidden, and a PKJS restart that keeps what the watch held. Read, send and media paths still pass. |
| Backend adapter | `make tdlib-check` | `unread_changed` coalescing, `media_changed` for demanded files only, `ids` and `before_message_id` (validation, mutual exclusion, chat check), a changed item evicted after the fence dropped as `read.changed`, the separate `/updates` slot class, `temporary_message_id` kept. 82 tests. |
| API | `make api-check` | `sends?key=`, `ids` with `missing` and deduplication, `before_message_id`, new event groups, `variant`/`known_variant`/`unchanged`, the 12 s media deadline, single-flight and the media slot, access re-checked after a render, the `updates` rate limiter. 191 tests. |
| Functional contract | `make functional-test` | Laravel → real C++ adapter: a lost send answer found by its key with nothing sent twice, messages read by id with `missing`, an older page before a message, conflicting parameters refused, unread counters per list, plus every earlier contract. 51 tests; browser flow passes. |
| Media service | `make media-check` | 4 Mpx limit before decoding, one large decode at a time, cancellation, progressive, greyscale, 4:4:4 and CMYK JPEGs, fuzzing; about 20 ms per gabbro render. |
| Workflows | `make workflow-audit` | No new jobs; actionlint and zizmor clean. |
| Package | `make app-size` | Release 54,940 B (emery) and 57,140 B (gabbro), budget 57,344 B; diagnostic 56,652 and 58,848 B, budget 58,880 B. Stage 5: 52,536, 54,696, 54,240 and 56,408 B. |

## Emulator checks

`make app-emulator-check PLATFORM=<emery|gabbro>` now also walks the sync path
(`tests/emulator/sync_path.sh`) against the mock API's control endpoint: a
renamed chat moved to the top while another is selected, a new message, the
history following new messages, an edit and a deletion, an edit while the
reader is open, the reader menu with Reload, a replaced photo in the reader and
the viewer, a Bluetooth gap with a message added and later deleted, and the chat
list after returning.

Observed on 2026-10-03 with SDK 4.33.1 (the Russian language pack installed on
gabbro; the app UI follows the English system locale):

- All four paths pass on emery and gabbro; screenshots were checked.
- Lowest free heap: emery 19,364 B, gabbro 16,864 B (floor 16,384 B), both while
  a photo is held and a menu is open. Deepest stack: 1,133 B on both.
- The emulated phone (pypkjs) restarts PKJS when Bluetooth returns and aborts
  in V8 when a runtime with pending timers is replaced; the emulator scripts
  load `tests/emulator/pypkjs/sitecustomize.py`, which waits for the old runtime
  to finish before the new one starts. The watch does not notice the emulated
  Bluetooth gap, so recovery there relies on the PKJS announcement.
- Found and fixed through the emulator: a PKJS instance above 2³¹ that the
  phone sent as a negative integer, a stalled AppMessage queue after a lost
  callback, a new PKJS that the watch never learned about, a stack peak of
  1,437 B on the send-result path (now 1,133 B) and the reader banner hidden at
  the end of long messages.

## Manual acceptance on hardware

Record the watch, phone, companion app and versions for every row. Never
record tokens, cursors or Telegram credentials.

- [ ] Changes from another client: new, edited and deleted messages; unread
  counters; order; archive moves; with the chat list, a chat, the reader and
  the viewer on screen.
- [ ] Time from the change to the watch on an active screen: p95 ≤ 5 s
  (≤ 8 s idle); after a handshake ≤ 10 s with the journal kept, ≤ 30 s after a
  resync.
- [ ] No AppMessage traffic while nothing changes; 12–30 polls per minute for
  the account on screen.
- [ ] Bluetooth off and on after an HTTP answer; the companion app unloaded;
  Wi-Fi ↔ mobile; LAN and public HTTPS; SOCKS5 and MTProto proxies.
- [ ] A quick reply while a photo is transferring; photos and albums while a
  send is pending; gestures during list moves.
- [ ] Logout, removal and a new login of an account from the settings while
  its screens are open.
- [ ] Battery use over an hour with the app open; Android and iOS.

## Guarantees

- An open client converges to the state Telegram makes available; replays and
  reconnects never repeat a send or mix accounts, servers or authorizations.
- A batch is applied whole or not at all and acknowledged; a lost one is
  resent, a stuck link is probed and repaired without user action.
- Nothing from Telegram is stored on the phone or the watch beyond the session;
  sync never marks anything read and never opens secret, self-destructing or
  unpurchased paid media.
- Every media request is authorised against the current session before a cached
  image is shown, and again after a render.

## Known limits

- PKJS does not run while the app is closed; the next start reads everything
  again.
- A revoked token or logout is noticed on the next poll; while the phone is
  offline the watch keeps what it shows.
- An `unknown` send whose adapter state was lost stays `unknown`.
- Load with 8 accounts, two devices and a burst of 6,000 events is not yet
  measured; the journal keeps 5,000 events per account and a longer gap
  resynchronises.
- The diagnostic gabbro build has 32 B left under its stage budget and gabbro
  about 480 B of heap above the floor with a photo and a menu open; later
  stages must pay for new code with savings.
