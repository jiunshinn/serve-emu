---
name: serve-emu
description: Control, inspect, and test Android emulators or attached Android devices through a running serve-emu HTTP API. Use when asked to drive an Android app, inspect UI accessibility trees, take screenshots, tap/swipe/type, install or launch APKs, open deep links, stream logcat, simulate GPS routes, test foldable postures, or inject camera/QR images via serve-emu.
---

# serve-emu

Use `serve-emu`'s HTTP API instead of shelling out to `adb shell input` or `uiautomator` directly. `serve-emu` writes input straight to scrcpy's control socket (low latency), keeps video/state synchronized, and exposes structured JSON responses.

Default base URL:

```sh
BASE="${SERVE_EMU_URL:-http://127.0.0.1:3300}"
```

If `serve-emu` was started with `--token` or on a non-loopback host, pass `-H "Authorization: Bearer $SERVE_EMU_TOKEN"` on every request. Never print or leak the token.

## 1. Check or Start the Server

Always check `/health` first before launching a new instance:

```sh
curl -sf "$BASE/health"
```

If nothing is listening on `$BASE`, start `serve-emu` in the background (requires Bun 1.3.13+ and `adb` on `PATH`):

```sh
# Attach to the only booted device or emulator
bunx serve-emu@latest

# Launch a specific AVD (uses -gpu host by default on desktop; headless on Linux without display)
bunx serve-emu@latest --avd Pixel_8 --no-emulator-window

# macOS emulator: opt into native-resolution VideoToolbox capture
bunx serve-emu@latest --avd Pixel_8 --host-capture
```

Useful discovery commands before starting:

```sh
bunx serve-emu@latest --avd-list
bunx serve-emu@latest --running-avds
curl -s "$BASE/api"          # Active device and stream size
curl -s "$BASE/api/devices"  # Connected devices
```

Wait until `/health` reports a connected device before sending actions.

## 2. Core Loop: Observe → Act → Verify

### Use a guarded action when available

Read a fresh screen with `GET /api/agent/observe`. Use its `snapshot` and the target's `ref` together.
Set `waitFor` to the expected result. Check for `verification: "matched"` before the next step.

```sh
curl -s "$BASE/api/agent/observe"
# Replace the snapshot ID and reference with the values from that screen.
curl -s -X POST "$BASE/api/agent/act" -H 'Content-Type: application/json' \
  -d '{"snapshot":"REPLACE","action":{"type":"tap","ref":"@1"},"waitFor":{"text":"Welcome"}}'
```

Use the returned observation for the next step. Read again after a stale snapshot or a device switch.
Never repeat an action automatically after a timeout or lost response. Use `POST /api/agent/wait` for another check without input.
Use the accessibility endpoints below if the server returns `404` for the observation.

### Prefer accessibility selectors over blind coordinates

Inspect the current UI hierarchy and foreground app first:

```sh
curl -s "$BASE/api/foreground"
curl -s "$BASE/api/accessibility"
```

Tap a node directly by selector (the server computes the node's center and dispatches the tap):

```sh
curl -s -X POST "$BASE/api/accessibility/tap" \
  -H 'Content-Type: application/json' \
  -d '{"selector":{"resourceId":"com.example:id/login"}}'

curl -s -X POST "$BASE/api/accessibility/tap" \
  -H 'Content-Type: application/json' \
  -d '{"selector":{"textContains":"Continue","clickable":true}}'
```

Supported selector fields (at least one required):
- Exact or substring strings: `id`, `text`, `textContains`, `contentDescription`, `contentDescriptionContains`, `resourceId`, `resourceIdContains`, `className`, `packageName`
- Booleans: `clickable`, `enabled`
- Disambiguation: `index` (0-based integer match index)

### Visual verification

Take a screenshot whenever layout, canvas/WebView/map rendering, or visual state matters:

```sh
curl -s "$BASE/api/screenshot" --output /tmp/screen.png
# Or JSON with base64 PNG:
curl -s "$BASE/api/screenshot?format=base64"
```

### Direct input (normalized `0..1` coordinates)

Use normalized coordinates (`0` to `1` along width and height) when tapping custom views or swiping:

```sh
# Tap screen center
curl -s -X POST "$BASE/api/tap" \
  -H 'Content-Type: application/json' \
  -d '{"x":0.5,"y":0.5}'

# Scroll down (swipe up)
curl -s -X POST "$BASE/api/swipe" \
  -H 'Content-Type: application/json' \
  -d '{"x1":0.5,"y1":0.8,"x2":0.5,"y2":0.2,"durationMs":350}'

# Type text (max 300 UTF-8 bytes per call)
curl -s -X POST "$BASE/api/text" \
  -H 'Content-Type: application/json' \
  -d '{"text":"hello@example.com"}'

# Navigation & hardware keys: "back", "home", "recents", "power"
curl -s -X POST "$BASE/api/key" \
  -H 'Content-Type: application/json' \
  -d '{"key":"back"}'

# Raw Android keycode (e.g., 66 = Enter, 29 + metaState 4096 = Ctrl+A)
curl -s -X POST "$BASE/api/key" \
  -H 'Content-Type: application/json' \
  -d '{"keycode":66}'
```

Pass `"record": false` on any input/location/foldable payload if you want to omit it from session recording.

## 3. App Management & Deep Links

```sh
# Install APK
curl -s -X POST "$BASE/api/apps/install" -F apk=@/path/to/app.apk

# Launch app (activity is optional)
curl -s -X POST "$BASE/api/apps/launch" \
  -H 'Content-Type: application/json' \
  -d '{"packageName":"com.example.app","activity":".MainActivity"}'

# Open a deep link (optional packageName skips the app chooser)
curl -s -X POST "$BASE/api/deep-link" \
  -H 'Content-Type: application/json' \
  -d '{"url":"myapp://profile/42","packageName":"com.example.app"}'

# Clear app data, force-stop, or grant a runtime permission
curl -s -X POST "$BASE/api/apps/clear" -H 'Content-Type: application/json' -d '{"packageName":"com.example.app"}'
curl -s -X POST "$BASE/api/apps/force-stop" -H 'Content-Type: application/json' -d '{"packageName":"com.example.app"}'
curl -s -X POST "$BASE/api/apps/grant" -H 'Content-Type: application/json' -d '{"packageName":"com.example.app","permission":"android.permission.POST_NOTIFICATIONS"}'

# Import a file or media item onto the device
curl -s -X POST "$BASE/api/files/import" -F file=@/path/to/photo.png
```

## 4. Logs, Device State, Location, Foldables & Camera

### Logcat (bounded SSE)

`/api/logcat` streams Server-Sent Events from the live tail. **Always pass `--max-time`** so `curl` exits cleanly:

```sh
curl -sN --max-time 5 "$BASE/api/logcat?package=com.example.app&search=error"
```

### Device settings

```sh
curl -s -X POST "$BASE/api/orientation" -H 'Content-Type: application/json' -d '{"orientation":"landscape"}'  # portrait | landscape
curl -s -X POST "$BASE/api/night-mode"  -H 'Content-Type: application/json' -d '{"mode":"dark"}'              # dark | light
curl -s -X POST "$BASE/api/font-scale"  -H 'Content-Type: application/json' -d '{"scale":1.3}'
curl -s -X POST "$BASE/api/network"     -H 'Content-Type: application/json' -d '{"enabled":false}'
```

### GPS location & route playback (emulator-only)

```sh
curl -s -X POST "$BASE/api/location" \
  -H 'Content-Type: application/json' \
  -d '{"latitude":37.5665,"longitude":126.978}'

curl -s -X POST "$BASE/api/route" \
  -H 'Content-Type: application/json' \
  -d '{"speedKph":30,"multiplier":1,"loop":false,"waypoints":[{"latitude":37.5665,"longitude":126.978},{"latitude":37.5651,"longitude":126.98955}]}'

curl -s -X DELETE "$BASE/api/route"
```

### Foldable postures (foldable AVDs)

```sh
curl -s "$BASE/api/foldable"
curl -s -X POST "$BASE/api/foldable" \
  -H 'Content-Type: application/json' \
  -d '{"posture":"folded"}'   # folded | half-open | unfolded
```

### Camera / QR code image injection (experimental, emulator-only)

Start the AVD with `cameraBack: "uploaded"` (or `cameraFront: "uploaded"`), then upload a PNG (up to 8 MiB, 1–4096 px):

```sh
curl -s -X POST "$BASE/api/avds/start" \
  -H 'Content-Type: application/json' \
  -d '{"avd":"Pixel_8","cameraBack":"uploaded","select":true}'

curl -s -X PUT --data-binary @qr.png "$BASE/api/camera/image?restartApp=true"
```

Android reloads the injected PNG when the app reopens the camera (`restartApp=true` force-stops and relaunches the foreground app).

### Session replay

All input, location, and posture actions are recorded by default:

```sh
curl -s "$BASE/api/session/export"
curl -s -X POST "$BASE/api/session/replay" -H 'Content-Type: application/json' -d '{"multiplier":2}'
curl -s -X DELETE "$BASE/api/session"
```

## 5. Multi-Device Targeting

Target a specific online device without changing the active device by prefixing `/d/<serial>` (URL-encoded) before `/health` or `/api/...`:

```sh
curl -s "$BASE/d/emulator-5556/health"
curl -s -X POST "$BASE/d/emulator-5556/api/tap" \
  -H 'Content-Type: application/json' -d '{"x":0.5,"y":0.5}'
```

Switch the default selected device with `POST /api/devices/select` (`{"serial":"emulator-5556"}`), or manage AVDs with `POST /api/avds/start` and `POST /api/avds/stop`.

## 6. Error Handling & Guidelines

- Errors return structured JSON: `{"ok":false,"error":{"code":"...","message":"...","reason":"..."}}`.
- **`409` with `reason: "device-in-use"`**: another scrcpy session is already encoding the device. Close the competing session instead of stacking encoders.
- **`503` with `reason: "adb-device-unavailable"`**: device went offline or is still booting; inspect `GET /api/devices` or `/health`.
- **Do not bypass `serve-emu` with `adb shell input`** while a session is active—`serve-emu` keeps input low-latency and recorded in session history.
- **Keep `/api/logcat` bounded** with `--max-time` or a background process you terminate promptly.
