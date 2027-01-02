# Roadmap

Stage 0 proves configuration and connectivity through every service. Stage 1
adds durable multi-account slots, phone/email/code/password/QR authorization,
session recovery, proxy control, logout, and local deletion. It deliberately
does not add chats, messages, replies, dictation, keyboard input, media, update
synchronization, WebSockets, Redis, queues, passkeys, bot login, or remote
Telegram account deletion. Those remain Stage 2+ work.

Stage 2 now supplies phone owner settings and manually issued device tokens, reconciliation, chat/history reads, interest leases, signed pagination and update invalidations. Sending, full watch-side chat navigation, dictation, keyboard input, media, secret chats, forum topics, passkeys, WebSockets and remote account deletion remain later work.

Stage 3 adds the read-only watch client: account choice, main and archive chat
lists, paged history, a full-text reader and touch navigation on touch watches,
over a chunked AppMessage protocol. The backend keeps media captions, names
non-text content kinds and refuses chat lists of unauthorized accounts
explicitly. Sending, media, `/updates`-driven sync and offline storage remain
later work.

Stage 4 adds writing: replies and new messages from the watch with Pebble
Dictation or quick replies, a review page, idempotent sends with an honest
result (`sent`, `failed`, `unknown`) that survive leaving the screen or closing
the app, notification cards, one token model with device and maintenance
permissions, and a static memory budget for the watch app. Diorite and flint
are no longer supported. Keyboard input, media, `/updates`-driven chat sync,
read markers and offline storage remain later work.

Stage 5 adds images: channel posts and messages with photos, albums, spoilers
and still frames of videos and files are shown on the watch, prepared on the
server for the exact screen and memory of emery and gabbro by a new isolated
`backend-media` service, sent over AppMessage with resumable chunks behind
every other answer, and cached on the server and in PKJS. The settings page is
available in English and Russian. Video and audio playback, zoom, sending
files, `/updates`-driven sync and offline storage remain later work.

Stage 6 makes an open client near-realtime: PKJS polls `/updates` with an
adaptive tempo for the account on screen, re-reads only what changed and sends
the differences to the watch as acknowledged batches, so chat lists, chats,
the reader and the photo viewer follow Telegram without manual refreshes while
keeping the selection and reading position. Reconnects after Bluetooth gaps or
a PKJS restart resume through a handshake, sends are never repeated by
themselves and their results reach the watch even across gaps. The backends
gain short bounded polling, message reads by id, coalesced unread and file
events, a conditional image check and stricter time and memory limits. Long
polling, WebSockets, read markers, offline storage of Telegram content,
keyboard input, video and audio remain later work.

Stage 7 focuses on production hardening: security, operational readiness,
resource bounds, and deployment gates across all services.

Stage 8 streamlines self-hosting with a 1-command GHCR deployment flow and a
simplified Vue 3 `/settings` rework.
