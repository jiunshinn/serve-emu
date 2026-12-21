# Changelog

All notable changes to `serve-emu` are documented here.

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html):

- `patch` for fixes and small internal improvements
- `minor` for backwards-compatible user-facing features or APIs
- `major` for breaking CLI, HTTP API, WebSocket protocol, package, or runtime behavior

## 1.0.1 - 2026-12-22

### Changed

- Removed the downstream project references from the README.

## 1.0.0 - 2026-12-21

### Added

- Experimental agent actions let you inspect the screen, select an element, and verify the result. The server rejects stale screen references before it sends input.
- Run saved JSON flows with `serve-emu run agent-flow.json`. Use the optional Android observer for repeated checks.
- Try faster screenshots and accessibility checks with `--fast-inspection` on Android 14 or later. This feature is experimental.
- Preview one trusted APK with the experimental apksim backend. Install apksim separately.
- Follow the phone and foldable demo to find a checkout button that falls outside its card on a small screen.

### Changed

- `POST /api/accessibility/tap` reads a fresh tree and taps the visible part of the target. Expect HTTP 409 for competing input, a busy agent, a disabled target, or incompatible bounds. Expect HTTP 503 if Android cannot report the display size.
- Device-specific requests cannot change the global device selection. Stopping a pinned emulator releases its stream slot.

### Fixed

- The browser limits the video decode queue and replaces stalled decoders.
- Switching devices keeps other emulators running and updates the stream quality for the selected device.
- Session replay skips delays from discarded events. Route playback preserves progress across pauses and keeps the final altitude.
- The server checks the original bind host and keeps token redirects on the same origin.

## 0.2.0 - 2026-12-16

### Added

- Multi-device streaming and routing under `/d/<serial>/`, a live `/grid` dashboard for device tiles, and per-device stream quality controls via `/api/stream-quality`.
- Opt-in macOS `--host-capture` VideoToolbox encoding for Android emulators.
- Deep-link opening via Android `VIEW` intents (`/api/deep-link`), simulated FCM push notifications, and a Push & Deep Links UI panel.
- Camera image (QR code) upload to running emulators and AVD camera selection from the UI and API.
- Reusable `serve-emu` agent skill (`skills/serve-emu/SKILL.md`) and agent quickstart docs.
- `--single-server` benchmark mode and server-cost benchmarks for multi-client, multi-device workloads.
- Security policy (`SECURITY.md`), Code of Conduct, and GitHub issue/PR templates.

### Changed

- Overhauled the scrcpy startup handshake, push frame pump, worker reconnect, and streaming/decode/input/HTTP hot paths to reduce latency and copy overhead.
- Precompressed static JavaScript and CSS assets and reduced the UI bundle size for device grids and tiles.
- Replaced agent-facing prose checks with executable architecture and route-derived tests.

### Fixed

- Improved scrcpy stream recovery, isolated WebSocket viewers, and refused attaching to devices already streamed by another scrcpy session.
- Confirmed requested orientation before reporting success, awaited owned emulator cleanup on shutdown, and canceled opening device streams before stopping an emulator.
- Fixed logcat SSE final-batch delivery, held-key release when session replay ends or cancels, finite antipodal route interpolation, `geo fix` formatting, and camera file validation before boot.

## 0.1.0 - 2026-10-04

### Added

- Experimental: show a host webcam in the Android emulator's camera. Pass
  `--camera-back` or `--camera-front` with `--avd` to choose a webcam
  (`webcam<N>`), a still image (`imagefile:<path>`), or another emulator camera
  mode, and list webcams with `--webcam-list`. The preview can be slow, and the
  flags may change in a later release; the README's Camera section lists the
  known limitations. The CLI prints a notice when a camera flag is used.
- `/health` `keyFrameRecovery` reports `pendingResetAgeMs` and
  `resetBackoffMs`.

### Fixed

- Stop back-to-back video resets from freezing the stream for tens of seconds
  on slow devices. Session packets no longer trigger a reset, and reset
  requests that arrive before the pending restart's key frame are coalesced
  into it. The wait starts at 2.5 seconds and doubles for each reset that
  produces no frames, up to 30 seconds.

## 0.0.6 - 2026-09-21

### Changed

- Restore `serve-emu` as the repository, npm package, CLI, and browser UI name.
- Move the workspace to `packages/serve-emu` and update CI, release commands,
  package metadata, documentation, update checks, and temporary-file prefixes.
- Rename environment variables to the `SERVE_EMU_` prefix. Users of the
  temporary `serve-emul` package should install `serve-emu@latest`.
- Include the streaming recovery, API, runtime, and browser-test improvements
  merged since 0.0.5.

## 0.0.5 - 2026-07-12

### Breaking

- Define `serve-emul` as a CLI-only package with an empty export map. Root and
  deep JavaScript/TypeScript imports are now blocked; the installed
  `serve-emul` executable and documented runtime HTTP/WebSocket APIs remain the
  supported surfaces.

### Changed

- Remove confirmed internal dead helpers, fields, exports, and unreachable UI
  branches now that repository implementation files are no longer accidental
  package APIs. Session snapshots no longer include the always-true
  `recording` field.
- Add packed-tarball consumer tests and Knip static analysis to the package
  validation pipeline.
- Publish the cumulative package-boundary and runtime improvements as 0.0.5.

## 0.0.4 - 2026-06-21

### Added

- Release helper for patch, minor, major, and exact-version bumps.
- Release validation script that runs tests, server typecheck, UI typecheck, and the production UI build.

### Changed

- Bump the package version from 0.0.3 to 0.0.4.
- Document the release process and align README status text with the package version.

## 0.0.3 - 2026-06-21

### Added

- Device orientation, night mode, font scale, and multi-device routing controls.
- Logcat streaming, accessibility inspection, app management, route playback, and session replay workflows.
- H.264 WebSocket streaming with WebCodecs browser decoding and REST/WebSocket input controls.
