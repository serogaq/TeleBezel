# Stage 5 acceptance record

Scope: channel posts and messages with photos on the watch. The user opens a
channel or a conversation, reads a post with its caption, looks at the photo on
the whole screen, browses an album and returns to reading; reopening uses the
caches; media failures never break navigation, replies or send results.
Supported watches: emery and gabbro.

## What is shown

| Content | On the watch |
|---|---|
| Photo, album of up to 10 photos | Full-screen image, albums browsed vertically |
| Video, GIF, video message | Still frame from the JPEG thumbnail, labelled with the kind and duration |
| File with a JPEG thumbnail | Still preview and the file name |
| Spoiler | Hidden until Select or a tap; fetched only then (`reveal=1`) |
| Disappearing (secret or self-destructing) photo | "Open it on the phone"; never downloaded or opened |
| Link preview picture or carousel (`linkPreviewTypeAlbum`, up to 10 photos and video frames in one message) | The same viewer; the items of one message are browsed like an album, the history row reads `[Album 3] link` |
| Paid media | Purchased photos and video frames are shown and browsed like an album; items not bought stay "Paid content" and are never downloaded |
| Expired media | "No longer available" |
| Sticker, voice, audio, poll, location, other thumbnails (PNG, WebP, video) | Text label as before |

## Automated checks without Telegram

| Check | Command | Covers |
|---|---|---|
| Host C tests | `npm test` in `app/` (`tests/c.js`) | TBI1 decoder on the JS and Go contract vectors fed in 1, 3, 7, 64, 3990 and 60,000-byte pieces, round geometry, CRC, bad headers, references before the start, trailing and missing bytes; media controller (budget from free heap, `no_memory`, waiting with `retry_after` and the 30 s limit, resume with offset and tag after a timeout, a changed tag, corrupt stream retried once then reported, a late answer after another message, `media_cancel`, spoiler reveal, restrictions, album items); gesture classifier; album merge across pages; media-aware labels; reader text buffers that grow with the text; codec vectors for the new records. ASan and UBSan. |
| PKJS tests | `npm test` (`tests/media_test.js` and the rest) | base64, spec parsing, album grouping, media flags, LRU of ten images, chunking and offsets, waiting on the phone, resume from the cache, tag change, refusals, invalid renditions, a newer request aborting the older download, `reset()` clearing the cache, array-like byte arrays from the emulator bridge, the two transport lanes (a send result waits for at most one image chunk) and the "Photos" setting. |
| End-to-end without a watch | `npm test` (`tests/e2e/media_path.js`) | Real PKJS over real HTTP against the mock API, decoded again by the watch's C decoders: history with an album folded into one post, spoiler, restricted and video flags; a round photo downloaded, decoded and fitted to 260×195; the same photo from the phone cache without another request; resume from offset 500; rect spec 200×150; the third album item; spoiler hidden then revealed; restricted; a missing message; cancellation during a download; channel posts with signatures. `read_path.js` and `send_path.js` still pass. |
| Media service | `make media-check` (or `MEDIA_DOCKER=1`) | `go vet`, staticcheck 2026.2.1, govulncheck v1.8.0 (no vulnerabilities), tests with the race detector: photo, portrait, panorama, small thumbnail, screenshot and grey images for both watches, colour kept for photos and size kept for screenshots under a tight budget, a 2 KiB budget, PNG, garbage, truncated, oversized dimensions refused before decoding, an oversized body, cancellation, deterministic output and tags, strict spec parsing, token checks, 413/422/503 answers, busy slots and deadlines; fuzzing of the decoder and the whole pipeline (the decoder fuzzer found an unbounded allocation from a huge declared canvas, fixed and kept as a regression input); benchmark about 22 ms per 800×800 → gabbro render. |
| Backend adapter | `make tdlib-check` | Size choice, JPEG thumbnails only, spoilers without `reveal`, secret and self-destructing photos restricted, album items and an index outside the album, asynchronous download that is not restarted while active, backoff after a stopped download, `unavailable` after four failures and retry after the TTL, bytes read only when asked, no `openMessageContent` or `viewMessages`, projections without file identities, the retired preview route answering 404 and strict media parameters. 71 tests. |
| API | `make api-check` | Every media state, a download prepared once then served from the cache, renderer refusals, busy and outages, renditions over the budget or for another screen refused, maintenance tokens and account claims, spec validation, lifecycle, the separate media rate limit, cache eviction and forgetting on logout; `/settings` in English and Russian by browser language and cookie, and every string the page uses present in both files. 182 tests. |
| Functional contract | `make functional-test` | Laravel → real C++ adapter → scripted Telegram: `content.media` and `is_channel_post` in history, a channel album item hidden by a spoiler, downloading, ready through the renderer, a second request without another download or render, another token's claims; contract fixtures updated. 48 tests. Browser pass: bootstrap, retry, login, recovery and switching the page to Russian and back. |
| Compose | `make integration-test` | The real stack with backend-media: the media service only on the internal `api-media` network with its own token and no ports or volumes, read-only, UID 10003, its health check inside the stack, and no secret in any log. |
| Package | `make app-build`, `make app-size` | Keys appended only, strings in resources, static image within 58 KiB and the stage budget. |
| Images | `make image-smoke COMPONENT=backend-media` | No shell, UID 10003, read-only with no network, health check, token absent from logs; image about 9.8 MB. |
| Workflows | `make workflow-audit` | New media, media-image and release jobs pinned by SHA; actionlint, zizmor, drift of Go, the Go image and versions. |

## Emulator checks

`make app-emulator-check PLATFORM=<emery|gabbro>` now also walks the media path
(`tests/emulator/media_path.sh`): the Photo item selected at the top of the
reader, the reader menu on a long Select, the selection gone after Down (Select
then opens the menu) and back after Up, the photo opened with Select, the viewer and
its overlay, an album browsed down and back up, a spoiler revealed, the viewer
menu, and the history row. `make app-screens SCREENS=media` takes the same
screens for review.

Observed on 2026-09-25 with SDK 4.33.1, English system language:

- The whole media path works on emery and gabbro. Images are centred; on gabbro
  the circle cuts the corners and the landscape photo of the mock is sent at
  about 90 % of the width to fit the memory budget in colour instead of falling
  back to four greys.
- Lowest free heap over the read, send and media walks: emery 22,224 B, gabbro
  18,072 B (floor 16,384 B). Deepest stack: 1,029 B on both.
- Static image: release emery 52,536 B, gabbro 54,696 B (Stage 4: 49,680 and
  51,544 B); diagnostic build 54,240 and 56,408 B. The selectable Photo item and
  the reader's own touch handling cost about 850 B after the list windows moved
  onto the shared touch module. The media code costs about
  6.9 KB before LTO; the table-driven codec, string tables, shared pull
  helpers, a shorter exit path and build flags gave back about 2.5 KB.
- The emulator bridge delivers AppMessage byte arrays as array-like objects,
  not arrays; PKJS now normalises them.
- The emulator has no touch input and emulated Bluetooth is fast, so gestures
  and transfer times are checked on hardware.

## Manual acceptance on hardware

Record the watch, phone, companion app and their versions for every row. Never
record tokens or Telegram credentials.

- [ ] A channel: a post with a caption and a photo, a long caption, a forwarded
  post, an album of 10 photos (Up and Down, vertical swipes), a signed post.
- [ ] A message with a link to a Telegram post or a site that shows a carousel
  of several photos; purchased and not purchased paid media of several items.
- [ ] A private chat and a group: photo, photo sent as a file, video (still
  frame), spoiler (Select and tap), disappearing photo, paid media.
- [ ] Reader: a tap on the Photo item opens it while it is visible, also after
  scrolling; a tap elsewhere and a long tap open the menu.
- [ ] Gestures: left-to-right swipe returns to the text, right-to-left swipe
  and a long tap open the menu; the system back gesture does not fire twice.
- [ ] On gabbro the image covers the screen without inner margins; the cut
  corners are acceptable.
- [ ] Reopening is faster; the adapter and API logs show no second download or
  render.
- [ ] Two accounts: switching during a transfer never shows the other
  account's photo.
- [ ] Back and changing the item during a transfer, Bluetooth off, restarting
  the app, changing the backend in the settings.
- [ ] A quick reply and its "Sent" arrive without a noticeable delay while an
  image is transferring.
- [ ] With a SOCKS5 or MTProto proxy photos still load.
- [ ] Time to the first rows and to the whole image on emery and gabbro with
  Android and iOS; target: at most 4 s from the server cache, at most 10 s cold
  on a good network. If the transfer is slower, lower the default budget.
- [ ] Real photos, portraits, panoramas, screenshots with text and diagrams
  look right on both watches (`make media-samples` shows the expected output).
- [ ] `/settings` in Russian and English, switching the language.
- [ ] Stage 3 and 4 reading, replies, quick replies and dictation without
  regressions.

## Guarantees

- The watch never allocates more than `free heap − 18 KiB` for an image, and
  every rendition is checked on the server against the budget and the screen it
  was made for before it is cached or sent.
- A photo is shown only to a token that may read the message, from the current
  session; a changed attachment, another session or a new pipeline never
  matches a cached image.
- Secret, self-destructing and paid media is never downloaded or opened;
  reading never marks anything as viewed.
- Image chunks never delay a send result by more than one chunk.

## Known limits

- No zoom or scrolling inside an image; long screenshots are shown whole and
  small.
- Only JPEG sources are decoded; PNG and WebP thumbnails are labelled.
- gabbro has about 1.7 KB of heap above the floor at the worst moment and about
  3 KB of room under the 58 KiB static cap in the diagnostic build, after the
  icons moved from drawing code into a 602-byte resource (about 2.1 KB saved);
  the next stages still have to pay for new code with savings.
- The rendition cache is per API container and empty after a restart.
