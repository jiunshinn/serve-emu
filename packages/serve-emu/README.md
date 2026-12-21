<!-- Generated from ../../README.md by scripts/sync-readme.ts. Do not edit directly. -->

# serve-emu

[![CI](https://github.com/jiunshinn/serve-emu/actions/workflows/ci.yml/badge.svg)](https://github.com/jiunshinn/serve-emu/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/serve-emu.svg)](https://www.npmjs.com/package/serve-emu)
[![npm downloads](https://img.shields.io/npm/dm/serve-emu.svg)](https://www.npmjs.com/package/serve-emu)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](https://github.com/jiunshinn/serve-emu/blob/main/LICENSE)

**Run Android app checks across emulators and real devices. Watch live in your browser and drive them from a coding agent.**

Stream your Android devices side by side, run the same app flow on each, and capture what changed. Use the browser UI yourself or let coding agents (Claude Code, Codex, Cursor, etc.) inspect the screen and send low-latency input over HTTP/WebSocket.

> **Choose your guide:**
> - **Humans:** Jump to [**Part 1: For Humans**](#part-1-for-humans) — quick start, browser UI, multi-device grid, everyday CLI flags, and setup tips.
> - **AI Agents (LLMs and LRMs):** Jump to [**Part 2: For AI Agents (LLMs and LRMs)**](#part-2-for-ai-agents-llms-and-lrms) — agent skill install, observe–act–verify contract, full HTTP/WebSocket API reference, error codes, and runtime semantics.

![Illustration of the checkout demo: Continue is off-screen on the phone and visible on the unfolded foldable](https://raw.githubusercontent.com/jiunshinn/serve-emu/main/examples/phone-foldable/comparison.svg)

**Try the two-device demo:** Open the same checkout deep link on a phone and an unfolded foldable — **Continue** falls outside the card on the phone but fits on the larger display. **[Run the phone/foldable demo](https://github.com/jiunshinn/serve-emu/blob/main/examples/phone-foldable/README.md)** for the sample APK, setup steps, and a copy-paste agent prompt.

**Downstream use:** [Expo Device Hub](https://expo.dev/blog/xcode-27-device-hub-expo-device-hub) uses a [fork of serve-emu](https://www.npmjs.com/package/expo-device-hub?activeTab=readme) for its Android streaming and input. [Callstack Mobile Dev](https://github.com/callstackincubator/mobile-dev/blob/main/THIRD_PARTY_NOTICES.md) ships a Node.js port of serve-emu v0.0.6.

---

## Part 1: For Humans

### Quick Start

**Requirements:**
- **Bun 1.3.13+** (required even when invoking via `npx`)
- **`adb`** on your `PATH` (from Android platform-tools)
- A booted Android emulator/device in `adb devices`, or an AVD name passed with `--avd`
- **Chrome, Edge, or Safari 16.4+** for WebCodecs decoding in the browser UI

Start streaming your connected device:

```sh
bunx serve-emu@latest
# or: npx serve-emu@latest
# -> Open http://127.0.0.1:3300
```

Common ways to start with an emulator:

```sh
# Launch an AVD with hardware GPU acceleration (~60 fps)
bunx serve-emu@latest --avd Pixel_8

# Launch headless (no native emulator window — great for laptops, SSH, CI)
bunx serve-emu@latest --avd Pixel_8 --no-emulator-window

# List available AVDs or running emulators
bunx serve-emu@latest --avd-list
bunx serve-emu@latest --running-avds
```

For the multi-device demo, use the [v0.2.0 GitHub release](https://github.com/jiunshinn/serve-emu/releases/tag/v0.2.0) as described in [the demo guide](https://github.com/jiunshinn/serve-emu/blob/main/examples/phone-foldable/README.md).

### What You Can Do

Current package version: see [`package.json`](package.json) and [`CHANGELOG.md`](CHANGELOG.md).

- **Live streaming & input:** Low-latency H.264 video decoded with WebCodecs (`--host-capture` VideoToolbox encoding available on macOS emulators), multi-tab viewing, tap/swipe/text/key input, keyboard shortcuts (select all, copy, paste, cut, undo, redo), and CJK IME composition.
- **Multi-device & AVDs:** Live `/grid` overview, per-device URLs (`/d/<serial>/`), device switching, AVD create/start/stop, and headless `--no-emulator-window` mode.
- **QA & device controls:** Fold / half-open / unfold postures for foldable AVDs, orientation, dark/light mode, font scale, network toggle, GPS location & GPX/KML/GeoJSON route playback, APK install, deep links, app clear/force-stop/permissions, media/file import, logcat viewer, accessibility tree browser, and session recording/replay.
- **Experimental:**
  - [Agent panel & flow runner](docs/agent-workflows.md) — verify screen state before each action and replay saved JSON flows via `serve-emu run`.
  - Host webcam, still image, or uploaded PNG as the emulator's Android camera (`--camera-back`, `--camera-front`) — see [Camera (Experimental)](#camera-experimental).
  - Optional [apksim preview](#apksim-preview-experimental) backend (`--backend apksim --apk <path>`) to run one trusted APK without ADB or a booted emulator, plus `--fast-accessibility` / `--fast-inspection` for Android 14+ scrcpy sessions.
- **Planned:** Embeddable Connect-style middleware (`serve-emu/middleware`) and compiled single binary.

### Browser UI

Open `http://127.0.0.1:3300` for the active device, or `http://127.0.0.1:3300/grid` for live side-by-side tiles of every online device (click **Open** on any tile to open its full UI at `/d/<serial>/`).

https://github.com/user-attachments/assets/5646d44c-7fd1-4e97-8705-b44b47c7fdc6

From the sidebar you can:
- Control pointer/keyboard/hardware buttons and capture screenshots
- Switch devices or create/start/stop AVDs (**Add emulator** requires Android SDK Command-line Tools, Java 17+, `ANDROID_HOME`, and pre-installed system images via SDK Manager)
- Test foldable postures (**Fold**, **Half-open**, **Unfold**) on Pixel Fold / Fold-in AVDs — the browser shows a flat view of the active display; rotate with **Orientation** for tabletop testing
- Adjust orientation, night mode, font scale, network, GPS location, and route playback (drag/import GPX, KML, GeoJSON, or waypoint JSON up to 2 MiB)
- Browse the accessibility tree, use the **Agent** panel to record portable JSON flows, filter/pause **Logcat**, install APKs / import files, and replay **Sessions**

### Common CLI Options

```text
serve-emu [-p <port>] [--host <addr>] [--token <secret>] [-s <serial>] [--avd <name>] [options]
serve-emu --backend apksim --apk <path> [--apksim-image <local-image>]
serve-emu --avd-list | --running-avds | --webcam-list
serve-emu run <flow.json> [-s <serial>] [--url <origin>]
```

| Flag | Default | What it does |
| --- | --- | --- |
| `-p, --port` | `3300` | HTTP port for the preview server |
| `-s, --serial` | auto | Target `adb` serial (required if multiple devices are online) |
| `--avd <name>` | none | Launch this AVD before streaming (stops with `serve-emu`) |
| `--no-emulator-window`, `--emulator-window` | auto | Hide or show the native emulator window (headless by default on Linux without `DISPLAY`/`WAYLAND_DISPLAY`) |
| `--gpu <mode>` | `host` (`swiftshader_indirect` headless) | Emulator GPU mode for `--avd` and UI launches |
| `--restart-avd` | `false` | Stop an already-running matching AVD before relaunching |
| `--host <addr>` | `127.0.0.1` | Bind address (`0.0.0.0` exposes on LAN and requires auth) |
| `--token <secret>` | auto off-loopback | Shared secret required on every request (`A-Za-z0-9._~-` only) |
| `--host-capture` | `false` | macOS emulators only: native-resolution VideoToolbox capture via emulator gRPC |
| `--camera-back`, `--camera-front` | AVD setting | Experimental. Emulator camera mode (`webcam0`, `uploaded`, `imagefile:<path>`, etc.) |
| `--avd-list`, `--running-avds`, `--webcam-list` | `false` | Print available AVDs, running emulators, or host webcams |

<details>
<summary><strong>All CLI flags</strong> (video quality, multi-device, uploads, access control, advanced)</summary>

| Flag | Default | Meaning |
| --- | --- | --- |
| `--unsafe-no-auth` | `false` | Allow a non-loopback bind with **no** authentication (dangerous — trusted isolated networks only) |
| `--allowed-host <name>` | none | Without `--token`, also allow this `Host` header (repeatable, no wildcards), e.g. behind a reverse proxy |
| `--allow-shared-device` | `false` | Stream a device even when another scrcpy session already encodes it (stacking encoders slows every stream) |
| `--fast-accessibility` | off | Read fresh trees through a persistent Android 14+ helper (experimental, scrcpy only) |
| `--fast-inspection` | off | Use the Android 14+ helper for both screenshots and fresh trees (experimental, scrcpy only) |
| `--agent-bridge <jar>` | off | Use a persistent Android screen reader; build from the [agent guide](docs/agent-workflows.md) |
| `--max-fps` | `60` | Cap source frame rate |
| `--bit-rate` | `8000000` | H.264 bit rate in bps |
| `--max-size` | `1280` | Downscale longest edge to N px (`0` = native). Emulator software H.264 holds 60 fps below ~1 MP, hence `1280` |
| `--key-frame-interval` | `10` | Advisory keyframe interval in seconds (`0` uses scrcpy's 10 s default); clients request keyframes on demand via `reset-video` |
| `--repeat-frame-ms` | `0` | Re-encode previous frame after N ms without changes (`0` = encoder default 100 ms; Android repeats at most 10 times) |
| `--max-devices` | `4` | Maximum devices streamed concurrently (selected + `/d/<serial>/`) |
| `--max-apk-upload-bytes` | `536870912` | Max APK upload size in bytes |
| `--max-media-upload-bytes` | `1073741824` | Max media/file upload size in bytes |
| `--max-active-uploads` | `2` | Max concurrent uploads reading, staging, or running through ADB |
| `--max-queued-uploads` | `4` | Max uploads waiting for a slot (extra requests receive `429`) |
| `--upload-queue-timeout-ms` | `5000` | Max upload queue wait time before returning `503` |
| `--emulator <path>` | auto | Android Emulator binary path (defaults to `PATH` or Android SDK env vars) |
| `--emulator-port <port>` | auto | Emulator console port for `--avd` (even port `5554`–`5682`) |

</details>

### Smooth Playback, Remote Access & Camera Tips

#### Smooth 60 fps Emulator Playback

Stuttering is almost always caused by the emulator falling back to a software Vulkan compositor (`llvmpipe`/`lavapipe` at ~20 fps). `serve-emu` launches AVDs with **`-gpu host`** by default whenever a display exists (and `swiftshader_indirect` on headless Linux). If you start an emulator yourself before attaching `-s`, pass `-gpu host`:

```sh
emulator @Pixel_8 -gpu host
```

On macOS, `--host-capture` encodes native display frames with host VideoToolbox instead of the guest software encoder (requires Xcode Command Line Tools / `xcrun swiftc`; falls back to scrcpy automatically on failure).

#### Remote / LAN Access

By default `serve-emu` binds to `127.0.0.1` (no password needed locally; cross-origin and DNS-rebinding browser requests are blocked). To share over a LAN:

```sh
bunx serve-emu@latest --host 0.0.0.0
# Prints a one-time URL: http://localhost:3300/?token=<secret>
```

- **Browser:** Open the printed `?token=` URL once — it sets an `HttpOnly; SameSite=Strict` cookie and redirects to a clean URL.
- **HTTPS required for remote video:** Browsers only expose WebCodecs in a [secure context](https://developer.mozilla.org/en-US/docs/Web/Security/Secure_Contexts) (`localhost`, `127.0.0.1`, or HTTPS). Over plain HTTP on a LAN IP, controls work but video shows `WebCodecs unsupported` — use an SSH port forward or TLS reverse proxy.

#### Camera (Experimental)

Feed your host webcam or an image into the emulator's Android camera (chosen at boot; requires `--avd`, plus `--restart-avd` if already running):

```sh
serve-emu --webcam-list
serve-emu --avd Pixel_8 --camera-back webcam0
```

- Also accepts `emulated`, `environment`, `virtualscene` (back only), `none`, `uploaded` (for QR/scanner testing via the UI **Camera** panel or API), and CLI-only file modes `imagefile:<path>`, `videofile:<path>`, `image360:<path>`.
- In the browser UI, expand **Cameras** on a stopped AVD row to pick cameras before clicking **Start**.
- **macOS:** Grant Camera permission to your terminal under **System Settings → Privacy & Security → Camera**. On Apple Silicon, update to **Android Emulator 37.2.12+** (`sdkmanager --install emulator`) to avoid an Emulator 36.6 idle slowdown (or set `hw.cpu.ncore=2` in the AVD's `config.ini`).
- Camera preview is capped at the webcam rate (~30 fps) and always uses the host machine's camera, not a remote viewer's browser camera. Report issues in [GitHub issues](https://github.com/jiunshinn/serve-emu/issues).

#### apksim Preview (Experimental)

The default backend uses scrcpy. The optional [apksim](https://github.com/aglose/apksim) backend runs one trusted APK without ADB or a booted emulator. The npm package includes the adapter; install the simulator executable or Docker image separately (see the [upstream license](https://github.com/aglose/apksim/blob/main/LICENSE) and [third-party notices](https://github.com/aglose/apksim/blob/main/THIRD-PARTY-NOTICES.md)).

From a source checkout, run `bun install` and `bun run build` first.

On Apple Silicon, install the [apksim CLI](https://github.com/aglose/apksim#quick-start) on `PATH`, then run:

```sh
bun packages/serve-emu/src/cli.ts --backend apksim --apk ./app.apk
```

On Linux, pull the image separately (the CLI only uses local images):

```sh
docker pull ghcr.io/aglose/apksim:0.101.0
bun packages/serve-emu/src/cli.ts --backend apksim --apk ./app.apk \
  --apksim-image ghcr.io/aglose/apksim:0.101.0
```

Open the printed URL and press Ctrl+C to stop the session. Docker mounts the APK read-only and creates a fresh container per launch. The simulator writes screenshots to a private temporary folder that the server removes after each request. Use trusted APKs only: the simulator runs app code on the host or in its container.

- Supports single-pointer input, taps, swipes, text, Back, and common editing keys via `/health`, `/api`, `/ws`, `/api/tap`, `/api/swipe`, `/api/text`, `/api/key`, `/api/screenshot`, `/api/accessibility`, and `/api/accessibility/tap`.
- Other API paths return HTTP `404` with reason `unsupported-backend` (device management, foreground app details, and logcat require scrcpy).
- Requires H.264 support; `--bit-rate` and `--max-fps` adjust the stream, while `--max-size`, `--key-frame-interval`, and `--repeat-frame-ms` have no effect.
- Check [app compatibility](https://github.com/aglose/apksim#limitations) before use and test device-specific behavior on Android.
- In a local Linux benchmark (20 paired trials, Android 15 emulator vs. Docker apksim), a full screenshot → tree → selector tap → verify tree → screenshot loop took a median of **182.7 ms** with scrcpy `--fast-inspection` and **203.4 ms** with apksim (excluding helper startup; see `packages/serve-emu/bench/README.md` in a source checkout).

---

## Part 2: For AI Agents (LLMs and LRMs)

This section is structured as a self-contained operating manual and API specification for coding agents and reasoning models (Claude Code, Codex, Cursor, custom tool runners).

### Agent Quick Setup

Install the reusable [`serve-emu` Agent Skill](https://github.com/jiunshinn/serve-emu/blob/main/skills/serve-emu/SKILL.md):

```sh
npx skills add jiunshinn/serve-emu
```

Or copy [`skills/serve-emu/SKILL.md`](https://github.com/jiunshinn/serve-emu/blob/main/skills/serve-emu/SKILL.md) into `.agents/skills/serve-emu/SKILL.md` (or `.claude/skills/serve-emu/SKILL.md`).

Minimal `AGENTS.md` / `CLAUDE.md` rule (if not using skills):

```markdown
An Android emulator/device is available via `serve-emu` at `http://127.0.0.1:3300` (start with `bunx serve-emu@latest` if `/health` is unreachable).
Use `GET /api/agent/observe` and `POST /api/agent/act` for guarded input. Use `GET /api/screenshot` for visual checks. Run `GET /api` for the active device and stream size.
```

### Agent Operating Rules

1. **Base URL & Auth:** Default `BASE=http://127.0.0.1:3300`. When `--token` or a non-loopback `--host` is active, send `Authorization: Bearer <token>` (or `?token=<token>`) on every request. Never print or leak the token.
2. **CLI-Only Package:** `serve-emu` exports **no** JS/TS import paths (`import "serve-emu"` is blocked). Drive it exclusively via the CLI binary and its HTTP/WebSocket endpoints.
3. **Always Check Health First:** Call `GET /health` before starting a new `serve-emu` instance. Wait for a connected device before sending input.
4. **Never Shell Out to `adb shell input`:** Use `serve-emu` endpoints so input goes directly through scrcpy's low-latency control socket and stays synchronized with session history.
5. **Preferred Action Loop (Observe → Act → Verify):**
   - Prefer guarded actions: `GET /api/agent/observe` → `POST /api/agent/act` (using `snapshot` + `ref` from the same response, with `waitFor`). Check `verification` before continuing; **never blindly retry after a timeout** — call `POST /api/agent/wait` or re-observe first.
   - Fallback to selector taps (`GET /api/accessibility` + `POST /api/accessibility/tap`) before blind normalized coordinates (`0..1` on `/api/tap`, `/api/swipe`).
   - Call `GET /api/screenshot` whenever layout, WebViews, maps, or visual regressions matter.
6. **Multi-Device Targeting:** Prefix `/d/<url-encoded-serial>` before `/health`, `/api/...`, or `/ws` to act on a specific device without switching the active device.
7. **Bound SSE Streams:** Always pass `--max-time <seconds>` when calling `GET /api/logcat` via `curl` so the command terminates cleanly.
8. **Session Recording Hygiene:** Input, location, and foldable posture actions are recorded by default; pass `"record": false` to omit noisy setup actions.

### Structured Error Contract

Every failed `/api` request returns HTTP status matching `error.code` and one JSON shape:

```json
{ "ok": false, "error": { "code": "rate_limited", "message": "upload queue is full", "reason": "upload-queue-full" } }
```

- **Error codes:** `invalid_request` (`400`), `invalid_json` (`400`), `unauthorized` (`401`), `forbidden` (`403`), `not_found` (`404`), `method_not_allowed` (`405`), `conflict` (`409`, e.g. stale snapshot, device switch, `device-in-use`, `device-pinned`), `payload_too_large` (`413`), `rate_limited` (`429`), `internal_error` (`500`, fixed message), `downstream_failure` (`502`), `service_unavailable` (`503`, e.g. `device-limit` or unreachable device), `downstream_timeout` (`504`).
- **Command failure reasons** (raw stderr goes to server logs, never leaked in error bodies):

| `reason` | `code` | Meaning |
| --- | --- | --- |
| `adb-device-unavailable` | `service_unavailable` | Device is offline, unauthorized, missing, or disconnected |
| `adb-timeout` | `downstream_timeout` | Command exceeded its deadline (including 120 s boot wait) |
| `adb-failed` | `downstream_failure` | Command failed on a reachable device |
| `adb-aborted` | `downstream_failure` | Command was cancelled (e.g. device switch or shutdown) |
| `adb-output-limit` | `downstream_failure` | Command output exceeded bounded limit |
| `adb-cleanup-failed` | `downstream_failure` | Temporary device file could not be removed |
| `emulator-failed` | `downstream_failure` | Emulator binary failed |

### Full API & Protocol Reference

All examples below assume `BASE=http://127.0.0.1:3300`. Expand any group to inspect exact endpoints, payloads, and runtime rules.

<details>
<summary><strong>1. Guarded Agent Actions & Inspection</strong> (<code>/api/agent/*</code>, <code>/api/screenshot</code>, <code>/api/accessibility</code>, <code>/api/foreground</code>, <code>/api/logcat</code>)</summary>

#### Guarded Agent Actions (Experimental)

See the [agent guide](docs/agent-workflows.md) for JSON flow format, `serve-emu run agent-flow.json`, persistent observer JAR setup (`--agent-bridge`), and benchmarks.

| Endpoint | Result |
| --- | --- |
| `GET /api/agent/observe` | Fresh screen observation with a `snapshot` ID and short element references (`@1`, `@2`, …) |
| `POST /api/agent/act` | One guarded action, `verification` result, and latest observation when available |
| `POST /api/agent/wait` | Bounded wait for an accessibility selector without dispatching device input |

Use `ref` and `snapshot` from the same observation; a stale snapshot returns `409` before dispatch. After dispatch, inspect `verification` — a timeout can follow a successful tap, so re-read the screen before deciding the next step.

#### Inspection & Selector Tapping

```sh
BASE=http://127.0.0.1:3300

curl "$BASE/api/screenshot" --output screen.png
curl "$BASE/api/screenshot?format=base64"
curl "$BASE/api/foreground"
curl "$BASE/api/accessibility"

curl -X POST "$BASE/api/accessibility/tap" \
  -H 'Content-Type: application/json' \
  -d '{"selector":{"resourceId":"com.example:id/login"}}'

curl -X POST "$BASE/api/accessibility/tap" \
  -H 'Content-Type: application/json' \
  -d '{"selector":{"textContains":"Continue","clickable":true}}'

curl -N --max-time 5 "$BASE/api/logcat?package=com.example.app&search=error"
```

- `POST /api/screenshot` accepts the same query parameters as `GET /api/screenshot` and returns the same image (for POST-only clients).
- By default, the scrcpy backend caches accessibility trees for up to 5 seconds, clearing the cache when input is accepted and again when a tap or touch release completes. Selector tap responses describe the node before the tap; read `GET /api/accessibility` after completion to check the new state.
- **Fast inspection for scrcpy (experimental, Android 14+):** Pass `--fast-inspection` for fresh trees and screenshots (or `--fast-accessibility` for trees only; do not combine with `--agent-bridge` or `--host-capture`). The first request pushes a small DEX helper to `/data/local/tmp` and keeps a `UiAutomation` connection open, clearing the Android node cache before each read and sharing concurrent tree captures without waiting for an idle screen. Fast screenshots return full-resolution PNG or base64 with `X-Serve-Emu-Screenshot: ui-automation` (waiting at least 50 ms after a tap/touch release; unsupported pixel formats or large frames fall back to `screencap -p`). If the helper fails, the server warns once and falls back to standard commands for the rest of the session, removing the DEX file on device switch or stop.
- **Inspecting an APK with `apksim`:** Shares concurrent tree reads and starts a fresh dump after each completed read. Because apksim limits control shell output to 256 KiB, larger trees retry with a compressed UI Automator dump (which may omit layout nodes) and return HTTP `502` (`reason: "apksim-tree-too-large"`) if still over the limit. Unsupported routes return HTTP `404` (`reason: "unsupported-backend"`).
- Logcat subscribers share one `adb logcat` child starting at the live tail (no buffered replay), delivering bounded `logs` SSE batches with source and queue drop counts. By default, each subscriber queues up to 256 lines and 256 KiB, evicting the oldest lines first and skipping any single line that exceeds the limit without dropping earlier lines. `/health` reports logcat metrics under `logcat`. Pausing Logcat in the browser closes its SSE connection.

</details>

<details>
<summary><strong>2. Direct Input & Foldable Postures</strong> (<code>/api/tap</code>, <code>/api/swipe</code>, <code>/api/text</code>, <code>/api/key</code>, <code>/api/foldable</code>)</summary>

#### Direct Input

Coordinates are normalized `0..1` and mapped to active screen pixels by the server. Text is normalized to scrcpy's 300-byte UTF-8 control limit before dispatch and recording.

```sh
curl -X POST "$BASE/api/tap" \
  -H 'Content-Type: application/json' \
  -d '{"x":0.5,"y":0.5}'

curl -X POST "$BASE/api/swipe" \
  -H 'Content-Type: application/json' \
  -d '{"x1":0.5,"y1":0.8,"x2":0.5,"y2":0.2,"durationMs":350}'

curl -X POST "$BASE/api/text" \
  -H 'Content-Type: application/json' \
  -d '{"text":"hello"}'

curl -X POST "$BASE/api/key" \
  -H 'Content-Type: application/json' \
  -d '{"key":"back"}'
```

Arbitrary Android keycodes accept optional `action` (`"down"` or `"up"`; omit for press) and optional `metaState` (`AMETA_*` bitmask: `0x1` shift, `0x2` alt, `0x1000` ctrl):

```sh
# Ctrl+A (select all)
curl -X POST "$BASE/api/key" \
  -H 'Content-Type: application/json' \
  -d '{"keycode":29,"metaState":4096}'

# Hold DPAD_DOWN, then release
curl -X POST "$BASE/api/key" -H 'Content-Type: application/json' -d '{"keycode":20,"action":"down"}'
curl -X POST "$BASE/api/key" -H 'Content-Type: application/json' -d '{"keycode":20,"action":"up"}'
```

#### Foldable Postures (Foldable Emulators)

Uses [Android's native posture commands](https://developer.android.com/blog/posts/emulator-control-for-adaptive-app-development) (`folded`, `half-open`, `unfolded`; stock Android, not Samsung One UI). Pass `"record": false` to omit from session history. Response `displayChanged` indicates whether screen dimensions changed after folding.

```sh
curl "$BASE/api/foldable"
curl -X POST "$BASE/api/foldable" \
  -H 'Content-Type: application/json' \
  -d '{"posture":"folded"}'
```

</details>

<details>
<summary><strong>3. Health, Devices, Multi-Device Routing & Stream Quality</strong> (<code>/health</code>, <code>/api</code>, <code>/api/devices*</code>, <code>/d/&lt;serial&gt;/*</code>, <code>/api/stream-quality</code>)</summary>

#### Health & Discovery

```sh
curl "$BASE/health"
curl "$BASE/api"
curl "$BASE/api/devices"
curl "$BASE/api/device-grid"
curl -X POST "$BASE/api/devices/select" \
  -H 'Content-Type: application/json' \
  -d '{"serial":"emulator-5554"}'
```

#### Multi-Device Prefix Routing (`/d/<serial>`)

Prefix `/health`, `/api/...`, or `/ws` with `/d/<url-encoded-serial>` to address any online device without changing the active selected device:

```sh
curl "$BASE/d/emulator-5556/health"
curl -X POST "$BASE/d/emulator-5556/api/tap" \
  -H 'Content-Type: application/json' \
  -d '{"x":0.5,"y":0.5}'
```

- First prefixed request opens that device's stream; it closes after 60 s with no WebSocket viewer, active request, logcat subscriber, route playback, or session replay.
- Exceeding `--max-devices` returns `503` (`reason: "device-limit"`); unknown serial returns `404`.
- `/api/devices/select` and `/api/avds/start` under a `/d/<serial>` prefix return `409` (`reason: "device-pinned"`).
- Selecting a device already streaming under a prefix promotes it to the selected stream; unprefixed URLs always hit the selected device.
- `/grid` tiles stream at low quality (`480 px`, `15 fps` by default) and restore full quality when opened or left.

#### Per-Device Stream Quality

`GET /api/stream-quality` reads current settings; `POST /api/stream-quality` updates `maxSize` (`0`–`8192`, `0` = native), `maxFps` (`1`–`120`), and `bitRate` (`100000`–`100000000`), restarting only that device's encoder:

```sh
curl "$BASE/api/stream-quality"
curl -X POST "$BASE/d/emulator-5556/api/stream-quality" \
  -H 'Content-Type: application/json' \
  -d '{"maxSize":720,"maxFps":30}'
```

</details>

<details>
<summary><strong>4. AVD Lifecycle & Camera Image Injection</strong> (<code>/api/avds/*</code>, <code>/api/webcams</code>, <code>/api/camera*</code>)</summary>

#### AVD Catalog, Create, Start & Stop

```sh
# Discover hardware profile IDs and installed, host-compatible system images
curl "$BASE/api/avds/catalog"

# Create a new AVD (returns 201 { "ok": true, "avd": "My_Fold" }; never overwrites)
curl -X POST "$BASE/api/avds/create" \
  -H 'Content-Type: application/json' \
  -d '{"name":"My_Fold","profile":"pixel_fold","image":"system-images;android-34;google_apis_playstore;arm64-v8a"}'

# Discover host webcams for optional cameraBack / cameraFront
curl "$BASE/api/webcams"

# Start or stop an AVD
curl -X POST "$BASE/api/avds/start" \
  -H 'Content-Type: application/json' \
  -d '{"avd":"Pixel_8","select":true}'

curl -X POST "$BASE/api/avds/stop" \
  -H 'Content-Type: application/json' \
  -d '{"serial":"emulator-5554"}'
```

- AVD names: 1–80 letters, digits, `_`, or `-`, starting with a letter or digit. Duplicates or concurrent creates return `409`; missing SDK tools return `503`; failing SDK commands return `502`.
- Emulators launched by `/api/avds/start` or `--avd` belong to `serve-emu` and stop on shutdown (`emu kill` + `SIGTERM`, then `SIGKILL` after 10 s). Already-running AVDs are attached to and left running. If an `--avd` emulator owned by the CLI exits while it is still the streamed device, the CLI exits with code `1`.

#### Camera / QR Image Injection (Experimental, Emulator-Only)

API camera modes for `POST /api/avds/start` (`cameraBack` / `cameraFront`): `emulated`, `none`, `uploaded`, `environment`, `webcam<N>`, `virtualscene` (back only). Both cameras cannot share one webcam; requesting cameras on an already-running AVD returns `409`. File modes (`imagefile:`, `videofile:`, `image360:`) are CLI-only to prevent arbitrary host file disclosure.

```sh
curl -X POST "$BASE/api/avds/start" \
  -H 'Content-Type: application/json' \
  -d '{"avd":"Pixel_8","cameraBack":"uploaded","cameraFront":"none"}'

curl "$BASE/api/camera"

# Replace staged PNG (raw PNG body <= 8 MiB, IHDR 1–4096 px)
curl -X PUT --data-binary @qr.png "$BASE/api/camera/image?camera=back&restartApp=true"
```

- `GET /api/camera` returns `{ "ok": true, "back": "uploaded", "front": "none" }` (unknown/unowned modes are `null`; CLI file paths are omitted).
- `PUT /api/camera/image?camera=back|front` rejects non-PNG with `400` and non-`uploaded` cameras with `409`.
- **Important:** Android reloads the injected PNG only when the app reopens its camera. Pass `restartApp=true` to force-stop and relaunch the foreground app (can discard unsaved state). Camera uploads are not recorded in session history.

</details>

<details>
<summary><strong>5. Device Settings, GPS Location & Route Playback</strong> (<code>/api/orientation</code>, <code>/api/night-mode</code>, <code>/api/font-scale</code>, <code>/api/network</code>, <code>/api/location</code>, <code>/api/route*</code>)</summary>

#### Device Settings

`portrait` and `landscape` follow the display's natural orientation from `wm size` (so tablets whose rotation `0` is landscape behave accurately).

```sh
curl "$BASE/api/orientation"
curl -X POST "$BASE/api/orientation" -H 'Content-Type: application/json' -d '{"orientation":"landscape"}'

curl "$BASE/api/night-mode"
curl -X POST "$BASE/api/night-mode" -H 'Content-Type: application/json' -d '{"mode":"dark"}'

curl "$BASE/api/font-scale"
curl -X POST "$BASE/api/font-scale" -H 'Content-Type: application/json' -d '{"scale":1.2}'

curl "$BASE/api/network"
curl -X POST "$BASE/api/network" -H 'Content-Type: application/json' -d '{"enabled":false}'
```

#### GPS Location & Route Playback (Emulator-Only, via `geo fix`)

```sh
curl "$BASE/api/location"
curl -X POST "$BASE/api/location" \
  -H 'Content-Type: application/json' \
  -d '{"latitude":37.5665,"longitude":126.978}'

curl -X POST "$BASE/api/route" \
  -H 'Content-Type: application/json' \
  -d '{"speedKph":30,"multiplier":1,"loop":false,"waypoints":[{"latitude":37.5665,"longitude":126.978},{"latitude":37.5651,"longitude":126.98955}]}'

curl "$BASE/api/route"
curl -X POST "$BASE/api/route/control" -H 'Content-Type: application/json' -d '{"action":"pause"}'
curl -X DELETE "$BASE/api/route"
```

</details>

<details>
<summary><strong>6. Apps, Deep Links, File Import & Session Replay</strong> (<code>/api/apps/*</code>, <code>/api/deep-link</code>, <code>/api/files/import</code>, <code>/api/session*</code>)</summary>

#### Apps, Deep Links & File Import

```sh
curl -X POST "$BASE/api/apps/install" -F apk=@/path/to/app.apk

curl -X POST "$BASE/api/apps/launch" \
  -H 'Content-Type: application/json' \
  -d '{"packageName":"com.example.app","activity":".MainActivity"}'

curl -X POST "$BASE/api/deep-link" \
  -H 'Content-Type: application/json' \
  -d '{"url":"myapp://profile/42?tab=posts"}'

curl -X POST "$BASE/api/deep-link" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/products/7","packageName":"com.example.app"}'

curl -X POST "$BASE/api/apps/clear" \
  -H 'Content-Type: application/json' \
  -d '{"packageName":"com.example.app"}'

curl -X POST "$BASE/api/apps/force-stop" \
  -H 'Content-Type: application/json' \
  -d '{"packageName":"com.example.app"}'

curl -X POST "$BASE/api/apps/grant" \
  -H 'Content-Type: application/json' \
  -d '{"packageName":"com.example.app","permission":"android.permission.POST_NOTIFICATIONS"}'

curl -X POST "$BASE/api/files/import" -F file=@/path/to/image.png
```

- `/api/deep-link` opens a `scheme:` URL (max 4096 chars) via `android.intent.action.VIEW` and waits for launch (`output` names the handling activity). Optional `packageName` skips the app chooser. Unhandled links return `502` (`reason: "adb-failed"`, message `no app on the device handles the link`).
- Uploads stream to private async temp files (cleaned up after ADB finishes), enforce actual byte limits even without `Content-Length` (`413` if oversized), cancel on device switch/shutdown, and expose queue metrics in `/health`.

#### Session Recording & Replay

```sh
curl "$BASE/api/session?limit=6"
curl "$BASE/api/session?limit=50&before=1200"
curl "$BASE/api/session/export"
curl -X POST "$BASE/api/session/replay" -H 'Content-Type: application/json' -d '{"multiplier":2}'
curl -X POST "$BASE/api/session/replay/stop"
curl -X DELETE "$BASE/api/session"
```

- History keeps up to 2,000 events and 1 MiB of UTF-8 JSON by default (including array brackets and commas), evicting the oldest events first and skipping any event that cannot fit on its own. Pages return chronological events with an exclusive `nextBefore` cursor and `hasMore` (event IDs can have gaps; each page copies only the requested slice).
- WebSocket touch pointers are recorded atomically per gesture (decided at `down`); replay skips orphaned moves/`up` events and releases pressed pointers on completion or cancellation.
- `/health` includes compact session counts and `responseMetrics` (previous `/health`, session page, and export byte/serialization stats).

</details>

<details>
<summary><strong>7. WebSocket API & Wire Protocol</strong> (<code>/ws</code>, <code>/ws?frame-meta=1</code>)</summary>

Connect to `/ws` (or `/d/<serial>/ws`) for raw Annex-B H.264 access units as binary messages. Send JSON control messages on the same socket:

```json
{"type":"tap","x":0.5,"y":0.5}
{"type":"swipe","x1":0.5,"y1":0.8,"x2":0.5,"y2":0.2,"durationMs":350}
{"type":"text","text":"hello"}
{"type":"key","keycode":66}
{"type":"key","keycode":29,"metaState":4096}
{"type":"key","keycode":20,"action":"down"}
{"type":"back"}
{"type":"reset-video"}
```

Connect with `/ws?frame-meta=1` to prepend a 24-byte `SEMU` v2 header before each H.264 access unit:
- `SEMU` magic (4 B), `version=2` (1 B), `flags` (1 B, bit 0 = keyframe), reserved (2 B), PTS (8 B BE, µs), server send time (8 B BE, epoch µs).

See the [protocol reference](docs/protocol.md) for full scrcpy v3/v4 framing, control packets, and `SEMU` v1/v2 wire formats.

</details>

<details>
<summary><strong>8. Runtime Internals, Security & Architecture</strong></summary>

#### Architecture

```text
+------------------+ adb forward  +-------------+  H.264 / WS   +---------+
| scrcpy-server.jar| <----------> | serve-emu   | ------------> | Browser |
| on device        | TCP tunnel   |   (Bun)     |  WebCodecs    | <canvas>|
|  - video socket  |              |             | <------------ |         |
|  - control socket|              |             |  input JSON   |         |
+------------------+              +-------------+               +---------+
```

1. Pushes verified `scrcpy-server-v4.0` (checked against upstream SHA-256) to `/data/local/tmp/serve-emu-scrcpy-server-v4.0.jar-<SHA-256 prefix>` and copies to a per-session path.
2. Opens `adb forward tcp:<localPort> localabstract:scrcpy_<scid>` after waiting up to 120 s for `getprop sys.boot_completed` = `1`.
3. Spawns `app_process` with scrcpy server, connects video + control sockets, forwards H.264 access units over WebSockets, and encodes normalized input into scrcpy control packets.

#### Access Control & Browser Defenses

- **Loopback (`127.0.0.0/8`, `::1`, `::ffff:127.x.x.x`, `localhost`):** No token required, but cross-origin WebSockets/state-changing requests (`Origin` mismatch), DNS-rebound `Host` headers (non-IP/non-`localhost`/non-`--allowed-host`), and cross-site subresource/API/WS requests (`Sec-Fetch-Site`) are rejected with `403`. Non-browser clients without those headers are unaffected.
- **Non-loopback (`--host 0.0.0.0`, etc.):** Requires `--token` (auto-generated if omitted; characters restricted to `A-Za-z0-9._~-`) unless `--unsafe-no-auth` is set. Missing/invalid token returns `401`. Tokens are never returned in `/health`, `/api`, errors, or reconnect URLs; rotate by restarting.

#### Stream Recovery, Contention & Health Metrics

- **`sourceState`:** `streaming` (frame within 2.5 s), `idle`, `stalled`, or `starting`. With connected viewers, silence >2.5 s triggers an encoder restart liveness check; single-keyframe responses double the backoff up to 30 s (`keyFrameRecovery.stallResetAfterMs`), resetting to 2.5 s after >16 sustained frames (<1 s apart). Input never triggers checks. Reset counts are tracked under `videoResetRequests`, `lastVideoResetReason`, `videoResetsByReason`, and `videoResetsLastMinute`.
- **Contention (`contention.otherScrcpySessions`):** Reads `/proc/net/unix` at startup, 2 s after stream start, and every 10 s to detect competing scrcpy sessions. Refuses shared devices (`409 device-in-use` / CLI exit) unless `--allow-shared-device` is set.
- **Executor lanes:** `/health` reports bounded subprocess executor activity. Queued commands start in priority order (`interactive`, then `default`, then `background` such as installs/imports), FIFO within each lane. By default, `background` work can use up to 7 of 8 active slots (reserving 1 for interactive/default work) and 8 queue slots stay reserved for `interactive` calls (e.g. GPS).
- **Browser decoder & route worker:** Stream reconnects/recoveries advance a stream generation (dropping stale events and disconnected input). Adaptive vsync pacing draws 1 frame per refresh when caught up (≤2 queued frames, older <1.5 refresh intervals old) and jumps to newest otherwise (`skipped` counter). Route import parses GPX/KML/GeoJSON/JSON (≤2 MiB, ≤10,000 waypoints) in a cancellable Web Worker and renders at ≤1,024 simplified screen-space points per 60 Hz frame.
- **macOS `--host-capture`:** Uses token-authenticated emulator gRPC (`-grpc <port> -grpc-use-token`, discovered via private `pid_<pid>.ini`), ignores `--max-size`, uses `--max-fps` and `--bit-rate`, and reports `stream.capture` (`host` or `scrcpy`) and `hostCaptureFallbackReason` in `/health` without exposing gRPC tokens.

</details>

---

## Development & Contributing

Local development from this repository:

```sh
bun install
bun run --filter serve-emu setup
bun run packages/serve-emu/src/cli.ts
# -> http://localhost:3300
```

`setup` downloads pinned `scrcpy-server-v4.0` into `vendor/` (verifying SHA-256 against `SHA256SUMS.txt`; lazy setup also runs on first CLI start) and builds the browser UI.

Run full validation before opening a PR (coverage floors, typechecks, build, package smoke, and README sync):

```sh
bun run docs:sync
bun run check
```

<details>
<summary><strong>More development commands, UI dev proxy, benchmarks & package rename notes</strong></summary>

#### Checks & Browser Tests

```sh
bun run --filter serve-emu dev
bun run --filter serve-emu typecheck
bun run --filter serve-emu typecheck:ui
bun run --filter serve-emu build
bun run docs:check
(cd packages/serve-emu && bunx playwright install chromium)
bun run --filter serve-emu test:browser
```

#### Vite UI Dev Proxy on a Custom Backend Port

`dev:ui` proxies `/api`, `/health`, and `/ws` to `http://localhost:3300` by default (auth/same-origin protections remain enforced):

```sh
# Terminal 1: backend
bun run packages/serve-emu/src/cli.ts --port 4319

# Terminal 2: UI proxying to that backend
SERVE_EMU_BACKEND_ORIGIN=http://localhost:4319 bun run --filter serve-emu dev:ui
```

#### Benchmarks

- **Streaming benchmark** (30 fps H.264 fixture over loopback WebSockets with 1, 4, and 10 viewers):

```sh
bun run --filter serve-emu bench:stream
```

- **Server-cost benchmark** (CPU, peak RSS, fps, transit percentiles, `/health` lag across devices and clients on Linux/macOS):

```sh
bun run --filter serve-emu bench:server -- \
  --serials emulator-5554,emulator-5556 --clients 1,10,25 \
  --duration 15 --warmup 4 --out bench.json

# Pass serve-emu flags to every server (use = when value starts with --)
bun run --filter serve-emu bench:server -- --serials emulator-5554 "--server-args=--max-size 720"
bun run --filter serve-emu bench:server -- --serials emulator-5554 --server-args=--host-capture

# Compare one multi-device server (--single-server) vs one server per device
bun run --filter serve-emu bench:server -- \
  --serials emulator-5554,emulator-5556,emulator-5558 --clients 1,5 --single-server
```

#### Package Rename (from `serve-emul`)

Starting with `0.0.6`, the package is named `serve-emu` again. If you installed the temporary `serve-emul` package, migrate with `npm uninstall -g serve-emul && npm install -g serve-emu@latest` (or `bunx serve-emu@latest`). Environment variables use the `SERVE_EMU_` prefix.

</details>

### Contributing

See [`CONTRIBUTING.md`](https://github.com/jiunshinn/serve-emu/blob/main/CONTRIBUTING.md) for development setup, validation steps, scrcpy protocol notes, and pull request guidelines.

### License

Apache-2.0. Bundles the upstream [scrcpy](https://github.com/Genymobile/scrcpy) server binary (Apache-2.0) at runtime.
