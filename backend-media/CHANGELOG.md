# Changelog

All notable changes to the TeleBezel media service will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Sources are limited to 4 Mpx before decoding, only one source above 1 Mpx is
  decoded at a time, and every stage checks for cancellation; progressive,
  greyscale, 4:4:4 and CMYK JPEGs are covered by tests.

### Added

- A private, stateless service that turns a Telegram JPEG into a TBI1 image for
  emery (200×228) and gabbro (260×260, round) within the memory budget the
  watch states: fitted and centred, 16 or 4 of the watch's 64 colours, damped
  Floyd–Steinberg for photos, sharp palettes for screenshots and diagrams.
- One bearer-authenticated route with strict parameters, a 5 MB body limit,
  size checks before decoding, a render deadline and bounded concurrency.
- No volumes, no network egress, no Telegram or database access; the image is
  `scratch` with a single static binary running as UID 10003.

### Fixed

- The peak memory of a render no longer grows with the source: a source above
  2 Mpx is box-averaged while it is converted into linear light, and sources
  above 16 Mpx are refused. A 40 Mpx JPEG used to need about 500 MiB; 16 Mpx
  now takes under 100 MiB.
