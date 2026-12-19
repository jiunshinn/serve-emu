# Streaming and control protocol reference

<!-- scrcpy-server-version: 4.0 -->

This document is the source of truth for the binary protocols implemented by
`serve-emu`. The vendored device server is scrcpy **4.0**, pinned by
`scripts/fetch-scrcpy.ts` together with its upstream SHA-256:

```text
scrcpy-server-v4.0  84924bd564a1eb6089c872c7521f968058977f91f5ff02514a8c74aff3210f3a
```

A server file with any other digest is never pushed to a device. The host parser remains compatible with the scrcpy v3
and v4 stream layouts so that protocol changes fail explicitly instead of being
mistaken for video data.

The scrcpy socket protocol is an upstream implementation detail and may change
between scrcpy releases. `SEMU` is the separate `serve-emu` WebSocket metadata
format. Unless a field says otherwise, every multi-byte integer below is
big-endian.

## scrcpy transport

The host creates an adb forward from `tcp:<port>` to
`localabstract:scrcpy_<scid>` in parallel with device jar preparation, starts
the device server with audio disabled and video and control enabled, then opens
two TCP connections through that forward:

1. the video socket, carrying the device/codec preamble and framed Annex-B video;
2. the control socket, carrying input and video-reset messages.

The device waits for every enabled socket before streaming. With
`send_dummy_byte=true`, current upstream scrcpy writes one `0x00` dummy byte to
the first enabled socket immediately upon accepting it (before accepting the
control socket), rather than one byte to every socket. The host uses this
directly to detect when `@scrcpy_<scid>` is listening without polling
`/proc/net/unix`: early TCP connects that hit immediate EOF or reset are retried
with short adaptive backoff until the dummy byte arrives. The host must not
blindly discard the first byte: `parseVideoPreamble()` accepts the video preamble
at offset 0 or 1 and validates its codec and dimensions. The control socket is
drained for any device-to-host events that this package does not consume.

With `startScrcpy({ video: false, ... })`, audio and video are disabled and
only the control connection is opened. That first socket receives the dummy
byte followed by the 64-byte device name, with no codec metadata or video
preamble. Its session has zero dimensions until a video provider supplies
them, and `readFrame()` returns `null`.

## Host capture

`--host-capture` opts macOS emulators into token-authenticated gRPC capture.
Discovery matches live `pid_<pid>.ini` registrations by `port.serial` in
`~/Library/Caches/TemporaryItems/avd/running/`. Linux discovery uses
`$XDG_RUNTIME_DIR/avd/running`, though host encoding is macOS-only. Both
`grpc.port` and `grpc.token` are required. The token is sent only in the
HTTP/2 bearer header, never in public diagnostics.

The screenshot RPC uses `ImageFormat` RGBA8888 with native dimensions and
MMAP transport pointing at a private, 64-MiB file. Each image message supplies
dimensions, rotation, sequence and timestamp. Messages are reassembled with
a chunk queue and capped at 1 MiB; pixels stay in the mapped file. Size changes
restart the encoder and emit a session packet before the new codec config.
The scrcpy session remains control-only, using the native display dimensions
for touch coordinates. Startup failures fall back to standard scrcpy capture;
runtime failures follow the normal session terminal/recovery path.

### Host encoder helper

`native/host-encoder.swift` is compiled on demand using `xcrun swiftc -O`.
The executable is cached under `~/.cache/serve-emu`, keyed by the source hash
and host architecture. It accepts the mmap path, width, height, bit rate,
maximum fps and keyframe interval in seconds. The interval defaults to 10 s,
including when `--key-frame-interval=0` selects the default. Periodic keyframes
are based on elapsed presentation time, including idle repeats. Host keyframe
requests do not restart the encoder and remain available to late viewers even
while another viewer is healthy. The file contains tightly packed, top-down
RGBA8888 pixels.
The helper preserves the MMAP row order while converting RGBA to BGRA.
The helper copies and converts pixels to top-down BGRA on an `f` stdin line.
A `k` line requests a keyframe, immediately encoding the last copied frame
when available and the frame-rate cap permits it. Every submission, including
requested keyframes, is spaced at least `1 / maxFps` seconds apart. New frames
are copied immediately; faster arrivals replace a single pending frame, which
is encoded at the next permitted time even if no more screenshots arrive.
After `max(200 ms, 1 / maxFps)` without an encode it repeats the last frame,
so the idle floor never exceeds the cap. CLI and per-stream quality caps use
the same encoder setting.

Stdout packets contain a `u32` payload length, `u8` flags (bit 0 keyframe,
bit 1 configuration), `u64` presentation timestamp in microseconds and an
Annex-B payload. An SPS/PPS configuration packet precedes every keyframe.
Host encoding uses H.264 Main with CAVLC entropy coding: leaving the entropy
mode at its encoder-specific default can select CABAC, whose decode cost at
native foldable resolutions can trigger the browser's backlog recovery.
The TypeScript reader rejects empty or over-32-MiB packets and truncated
streams. Closing the wrapper kills the helper; stderr contains diagnostics.

## Device server jar cache

Before starting the server, the host prepares the jar on the device. The cache
is content-addressed,
`/data/local/tmp/serve-emu-scrcpy-server-v<version>.jar-<first 24 hex of its SHA-256>`,
and is verified and copied to the session's working path in one `adb shell`
round-trip when `sha256sum` on the device matches the local jar's digest.
Otherwise (a missing, empty, or truncated file, or a device without `sha256sum`)
the host pushes the jar to a temporary path and runs one compound `adb shell`
command that flushes it (`fsync` when available, falling back to `sync`),
atomically `mv -f`s it over the cache name, and copies it to the working path,
so a hard stop cannot leave a complete-looking empty cache. Each session removes
its working copy when it ends. A damaged cache therefore repairs itself on the
next start; deleting it by hand is never required.

## Video preamble

Both supported layouts begin with a 64-byte UTF-8 device name, padded with NUL
bytes. An optional dummy byte may precede it.

| Protocol | Bytes after the device name |
| --- | --- |
| v3 | `u32 codec_id`, `u32 width`, `u32 height` (12 bytes) |
| v4 | `u32 codec_id`, followed by a normal 12-byte session packet: `u32 session_flags`, `u32 width`, `u32 height` (16 bytes total) |

The v4 fields are not a new monolithic codec-metadata structure: the codec id is
immediately followed by the same session record that may appear later in the
packet stream. Its `session_flags` field has bit 31 set; bit 0 is the
`client_resized` flag. Dimensions must be between 1 and 16,384 inclusive.

Recognized FourCC values are:

| Hex | Codec |
| --- | --- |
| `0x68323634` | H.264 (`h264`) |
| `0x68323635` | H.265 (`h265`) |
| `0x00617631` | AV1 (`av1`) |

The bundled browser UI currently supports H.264 only. A valid H.265 or AV1
preamble is therefore reported as an unsupported-codec error rather than passed
to WebCodecs.

## Video packets

Every packet begins with a 12-byte header. Video-frame payloads are Annex-B NAL
units and must be from 1 byte through 16 MiB. The host caps the total buffered
reader data at 32 MiB. EOF is clean only at a packet boundary; partial headers or
payloads are protocol errors.

### scrcpy v3 frame header

| Bits/bytes | Meaning |
| --- | --- |
| PTS bit 63 | codec configuration packet |
| PTS bit 62 | key frame |
| PTS bits 0-61 | presentation timestamp in microseconds |
| bytes 8-11 | `u32` payload size |

The first eight bytes are a single `u64` containing the flags and PTS. Both flag
bits are cleared before the PTS is exposed to callers.

### scrcpy v4 packet header

For a video frame, the 12 bytes are:

| Bits/bytes | Meaning |
| --- | --- |
| PTS bit 63 | session packet (not a video frame) |
| PTS bit 62 | codec configuration packet |
| PTS bit 61 | key frame |
| PTS bits 0-60 | presentation timestamp in microseconds |
| bytes 8-11 | `u32` payload size |

When bit 63 is set, the same 12 bytes are a session packet instead:

| Bytes | Meaning |
| --- | --- |
| 0-3 | `u32 flags`: bit 31 = session, bit 0 = client resized |
| 4-7 | `u32 width` |
| 8-11 | `u32 height` |

A session packet has no following video payload. It updates the active stream
dimensions; in particular, a packet with bit 0 set reports a client resize.
Codec-configuration packets set bit 62 and carry no meaningful PTS (the lower
PTS bits are zero in the upstream v4 stream).

Codec-configuration packets contain SPS/PPS data. `serve-emu` caches the latest
configuration and prepends it to key frames so that a browser joining or
refreshing mid-stream can initialize its decoder. It also keeps a small bounded
GOP cache (latest key frame plus up to 32 frames / 1 MiB of subsequent deltas)
so newly connected clients can start decoding immediately without forcing an
encoder restart; if no complete cached GOP is available, the server falls back
to requesting a key frame via `reset-video`. Slow clients drop frames until the
next key frame and may request a video reset.

A session packet starts a new encoder session, and the session's first packets
are a codec configuration and a key frame. `serve-emu` and the browser wait for
that key frame instead of requesting another reset, which would restart the
encoder before it can answer. Each reset also restarts the encoder, so while an
admitted reset has not yet produced a key frame, further reset requests from
the watchdog or clients are coalesced into it. The wait starts at 2.5 seconds
and doubles for each reset that produces no frames, up to 30 seconds.

Reset-video packets take a priority lane in the control queue: they are written
at the next step boundary of whatever gesture is running (at most one ~16–20 ms
step away) rather than after it, a queued reset absorbs later reset requests
even when gestures were queued in between, and resets do not count against the
gesture depth limit.

## Control socket packets

The current scrcpy 4.0 server accepts the following messages written by
`src/input.ts`. Message type and action fields are unsigned bytes; actions are
`0` down, `1` up, and `2` move.

| Operation | Type | Wire layout | Size |
| --- | --- | --- | --- |
| Inject keycode | `0` | `u8 type`, `u8 action`, `i32 keycode`, `i32 repeat`, `i32 meta_state` | 14 bytes |
| Inject text | `1` | `u8 type`, `u32 utf8_length`, UTF-8 bytes | 5 + N bytes |
| Inject touch | `2` | `u8 type`, `u8 action`, `u64 pointer_id`, `i32 x`, `i32 y`, `u16 screen_width`, `u16 screen_height`, `u16 pressure`, `u32 action_button`, `u32 buttons` | 32 bytes |
| Back or screen-on | `4` | `u8 type`, `u8 action` | 2 bytes |
| Reset video | `17` | `u8 type` | 1 byte |

Text is capped at 300 UTF-8 bytes and truncated only at a Unicode character
boundary. HTTP/WebSocket gesture coordinates are normalized from 0 through 1,
then converted to screen pixels before the touch packet is encoded. Home,
Recents, and Power use inject-keycode packets; Back uses type 4. Input must stay
on this socket rather than falling back to `adb shell input`, which adds
significant latency.

## Key frames: never wait for a periodic IDR

`--key-frame-interval` (default 10 s) is passed as the codec option
`i-frame-interval`, and `--repeat-frame-ms` as `repeat-previous-frame-after`.
Both are advisory. Measured on the Android 16 (API 36) x86_64 emulator image,
emulator 37.2.12, whose only H.264 encoder is the software
`c2.android.avc.encoder`:

- **The interval is counted in frames.** scrcpy configures the encoder with a
  nominal `KEY_FRAME_RATE` of 60, and the encoder turns the interval into
  `interval × 60` frames. The frame rate is variable, so the wall-clock gap is
  `interval × 60 / fps`. With `--key-frame-interval 2`, IDRs arrived every 119
  frames: 9.4 s apart at 12.4 fps on AVD `dev`, and 15 s apart at 7.2 fps on AVD
  `serve-emu-e2e`. The default of 10 s means 600 frames, nearly a minute or more
  at the 3–12 fps an emulator usually produces. scrcpy itself sets the same
  10 s (`DEFAULT_I_FRAME_INTERVAL` in its `SurfaceEncoder`), so
  `--key-frame-interval 0`, which omits the option, behaves like the default.
- **Repeats stop after 10 frames.** After the last screen change, the surface
  input repeats the previous frame at most 10 times, whatever the repeat delay,
  so a static screen sends no frames about a second later (see #165).

Method: start `serve-emu`, connect a raw `/ws?frame-meta=1` client that never
sends `reset-video`, and log the time of each key frame and the number of
frames since the previous one. Swipe through the REST API for a moving screen,
or leave the screen untouched for a static one.

So no recovery path may rely on a periodic IDR. Every wait for a key frame
requests one with a rate-limited `reset-video`:

| Who waits | Retry |
| --- | --- |
| Server: a new client, or one that fell behind (`awaitingKeyFrame`) | `SessionRecoveryWatchdog` requests a reset about every 2.5–3 s (it checks once a second) while any client waits. Retries are coalesced while a restart awaits its key frame, and back off for restarts that produce no frames. |
| Worker: a delta frame with no configured decoder, or before the first key frame | requests a key frame on that delta frame, at most every 400 ms |
| Worker: soft or hard recovery dropping until a key frame | requests a key frame on every dropped delta frame, at most every 400 ms (#128), so a reset the server coalesced is retried |

The server's gate, not the client, limits how often the encoder actually
restarts, so client retries cost only small WebSocket messages.

## `SEMU` WebSocket frame metadata

Plain `/ws` clients receive the raw Annex-B access unit in each binary WebSocket
message. Clients connecting to `/ws?frame-meta=1` receive one `SEMU` header
followed by the Annex-B access unit. There is no payload-length field because the
WebSocket message boundary supplies it.

### v1 (16 bytes)

| Bytes | Meaning |
| --- | --- |
| 0-3 | magic `SEMU` (`0x53454d55`) |
| 4 | version `1` |
| 5 | flags; bit 0 = key frame |
| 6-7 | reserved, zero |
| 8-15 | `u64` scrcpy PTS in microseconds |

### v2 (24 bytes)

v2 keeps all v1 fields and appends:

| Bytes | Meaning |
| --- | --- |
| 16-23 | `u64` server send time as Unix-epoch microseconds |

The server writer always emits v2. The shared browser/server parser accepts v1,
v2, and raw Annex-B messages. Unknown magic or version values are treated as raw
payloads. A PTS larger than JavaScript's safe integer range is exposed as
`null`; v1 and raw messages have no server send time.

## WebSocket JSON control and timing

Gesture messages accept an optional `requestId` (1–128 characters); success and
failure acknowledgements echo it. `ack: false` suppresses gesture acknowledgements.
The bundled UI requests acknowledgements for touch down/up and keyboard input,
while coalesced pointer moves use `ack: false`. A disconnected client's remaining
touches are released on the same device session, with distinct wire pointer IDs
for each client.

Each device queue permits up to 16 held keys across REST and WebSocket clients.
It also permits up to nine held pointers, with a limit of eight per WebSocket
client. This leaves one of scrcpy's ten pointers available for taps and swipes.
The server rejects a new hold above these limits with `control-queue-overloaded`
(HTTP 429 for REST). Matching releases keep their reserved queue slots.

Session recording is decided per pointer at its `down`: a touch `down` with
`"record": false` keeps that pointer's `move`, `up`, and disconnect release out
of the session, and a recorded `down` records them all, whatever their own
`record` fields say.

A timing request `{ "type": "clock-sync", "clientTsMs": 1000 }` receives
`{ "type": "clock-sync", "clientTsMs": 1000, "serverTsMs": 1005 }`.
Both timestamps are epoch milliseconds; the response is a timing sample, not a
control acknowledgement, and does not dispatch or record device input. The UI
uses the lowest-RTT sample from the last minute to estimate clock offset. Transit
and server-to-canvas values are estimates with an RTT/2 uncertainty; they remain
unavailable until synchronization succeeds. They exclude device capture/encoding
and compositor scanout. Decode and presentation-wait p95 use only the browser's
local clock and need no synchronization.

The worker waits for a keyframe when pending decode age exceeds 250 ms.
Before each submission, the worker checks for a full queue (48 operations)
or three seconds of queued work without decoder output. In either case, it
closes the decoder and waits for a fresh keyframe to rebuild it.
An empty decode queue does not trigger recovery.

## Golden byte sequences

These examples use H.264, dimensions 1080 (`0x0438`) by 1920 (`0x0780`), and
PTS 42 (`0x2a`). They are mirrored by the parser fixtures and must change
together with this document.

```text
v3-preamble-tail: 683236340000043800000780
v4-preamble-tail: 68323634800000000000043800000780
v3-key-header:    400000000000002a00000004
v4-key-header:    200000000000002a00000004
v4-resize:        800000010000043800000780
semu-v1:          53454d5501010000000000000000002a
semu-v2:          53454d5502010000000000000000002a00000000000f4240
```

The `SEMU` examples set the key-frame flag. The v2 send timestamp is 1,000,000
microseconds (1,000 milliseconds after the Unix epoch). A video payload follows
each `SEMU` header in an actual WebSocket message.

## scrcpy upgrade checklist

Treat a scrcpy server bump as a protocol change, even when upstream release
notes do not call one out.

1. Change `SCRCPY_VERSION` in `scripts/fetch-scrcpy.ts`, set
   `SCRCPY_SERVER_SHA256` to the `scrcpy-server-v<version>` line of the
   release's upstream `SHA256SUMS.txt` (and compare it with the release asset's
   digest), update the digest line above and the `vendor/scrcpy-server-v<version>`
   entry in `package.json` `files`, then fetch the new server.
2. Compare upstream `DesktopConnection`, `Streamer`, `ControlMessage`,
   `ControlMessageReader`, and server-option parsing with the pinned version.
3. Revalidate socket order and dummy-byte behavior; the device-name and stream
   preambles; v3/v4 session, configuration, and key-frame flags; PTS masking;
   payload bounds; and every encoder in `src/input.ts`.
4. Update the fixture version and golden bytes used by the scrcpy frame and
   `SEMU` tests. Update the version marker at the top of this file and any
   README version references in the same change.
5. Run the focused parser, frame-metadata, protocol-document, and README-sync
   tests, then run `bun run check` from the repository root.
6. With a booted emulator or device, verify the first video frame, browser
   refresh recovery, orientation/size changes, reset-video recovery, tap,
   swipe, text, key, Back, and multiple simultaneous clients.
7. Pack the npm workspace and confirm that its generated `README.md` and this
   `docs/protocol.md` are present and that every local link resolves inside the
   packed package.
