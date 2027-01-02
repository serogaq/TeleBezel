# Releases

Components release independently with `x.y.z-app`, `x.y.z-api`,
`x.y.z-tdlib`, and `x.y.z-media`. A tag must match the component version/changelog, belong to
`main`, and be greater than the previous component tag.

Changelogs follow [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/).
Until 1.0 everything accumulates under `## [Unreleased]`. Releasing a component
moves those entries under `## [x.y.z] - YYYY-MM-DD`; the release gate refuses a
tag without that heading.

Stage 1 sets `backend-api` and `backend-tdlib` to 0.2.0 while leaving the watch
application version unchanged.
Stage 2 independently sets the app, API and adapter to `0.2.0`; each component is tagged only when its own artifact and acceptance gates are ready.
Stage 3 sets the app, API and adapter to `0.3.0` under the same rule.
Stage 5 introduces `backend-media` with its own independent `x.y.z-media` release tag; Stages 4–6 continue independent per-component versioning under the same release gates.
The exact commit must first have a successful full-suite `CI` push run on main;
selective PR success is not a release preflight. Existing GitHub releases and
existing backend version image tags make reruns fail closed.

Backend workflows build amd64 and arm64 images natively, publish each candidate
by digest, and smoke and scan those exact digests before assembling the public
manifest. They then promote the version and `latest` tags, attach and verify
SBOM/provenance attestations, and record the final immutable manifest digest in
a GitHub Release.
The candidate manifest is attested and smoked on both native architectures
before a public version tag is written. `latest` is advanced only after that
version tag matches the verified candidate digest and the current `latest`
version is lower. If promotion fails after writing the immutable version tag,
operators must reconcile `latest` explicitly; a rerun must not overwrite the
existing version tag or rebuild different bytes.

The app release creates a GitHub draft, pauses at the protected
`repebble-production` environment, stages an invisible RePebble draft, and only
then publishes GitHub. No app tag should be created before the 1.0.0 listing and
real store assets are ready.
The publisher uses the exact checksum-verified PBW without an SDK rebuild and
fails closed if the pinned `pebble-tool` implementation changes. Its guarded
multipart payload forces an unpublished/invisible draft and verifies returned
state, but live RePebble staging still requires a protected environment and
separate operator approval. Local tests never publish remotely.
