# serve-emu design review and prototype results

This review used commit `71adcd7` and the local prototype. Three Astra 6.3 agents reviewed streaming, device ownership and agent workflows.
These measurements predate the review fixes in PR #265. The current element list also includes unnamed nodes with resource IDs.

## Recommendation

Keep scrcpy for video and input. Replace repeated Android screen dumps with a persistent reader on supported devices.
Use a fresh screen to check each target. Save the intent of a tap with the expected result.

The local 30 fps video fixture delivered at least 29.5 fps to each of ten viewers.
That test measures loopback delivery. It cannot measure guest encoding or browser presentation.
A fresh accessibility read on Android took about two seconds. The reader offered the largest measurable improvement for agent tasks.

The [workflow guide](../packages/serve-emu/docs/agent-workflows.md) explains how to build and run the prototype.
The [example](../packages/serve-emu/docs/examples/settings-apps.json) came from the browser panel on the test emulator.

## Measurements

I used a temporary Pixel 6 profile with Android 17, an arm64 system image and a 1080 × 2400 display.
The host used an Apple M1 Max, macOS, Bun 1.4.2 and the Android Emulator with host graphics.
The default video size was 576 × 1280. These measurements cover this configuration only.

### One fresh screen read

Each reader used the same local HTTP endpoint. Each run included one first read and 30 subsequent reads.
The median and 95th percentile exclude the first read. Times include the HTTP response body.
Each request required a new capture. This comparison excludes the existing five-second cache for ordinary accessibility reads.

| Screen | Reader | First read | Median | 95th percentile | Median speedup |
| --- | --- | ---: | ---: | ---: | ---: |
| Settings | Android dump | 2,057 ms | 2,023.6 ms | 2,360.1 ms | — |
| Settings | Observer | 188.4 ms | 20.3 ms | 25.4 ms | 99.7× |
| Display & touch | Android dump | 2,043.5 ms | 2,014.1 ms | 2,083.6 ms | — |
| Display & touch | Observer | 173.6 ms | 10.1 ms | 14.1 ms | 199.4× |

The benchmark checked the package, truncation flag and ordered element list on every read.
Both readers returned the same 31 elements from 75 Settings nodes. Display & touch produced 30 elements from 71 nodes.
On Settings the full JSON used 19,355 bytes. The compact observer response used 2,869 bytes, a reduction of 85%.
This compares bytes on the wire. It does not measure model tokens.

### One complete CLI run

Each run started a new CLI process against a running server. It read Settings, tapped Apps, checked for Default apps, pressed Back and checked for Network & internet.
All five final runs with each reader completed both checks.
The median fell from 10.727 seconds to 1.955 seconds. This is a **5.5× improvement for the complete task**.

| Reader | Run 1 | Run 2 | Run 3 | Run 4 | Run 5 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Android dump | 10,967 ms | 10,727 ms | 10,652 ms | 10,720 ms | 10,769 ms |
| Observer | 2,201 ms | 1,980 ms | 1,955 ms | 1,876 ms | 1,940 ms |

The app still needs time to change screens. The observer also waits for confirmation before it returns the next targets.
These results do not predict the speed of another app, physical device or browser stream.

### What failed during development

- A fast reader caught a Settings window at 828 pixels during a transition to 1,080 pixels. The guard stopped the tap.
  Waiting on every read increased static latency. The helper now waits for Android window changes. This version passed 20 consecutive navigation cycles.
- One Display read returned an unavailable tree. The problem did not recur in 800 diagnostic reads. The host retries a missing tree once.
- Android restored an earlier rotation lock when the initial helper disconnected. The helper now exits its process and releases its Android connection.
  Four rotation checks passed. The standard Android reader connected immediately afterward.
- A repeated action could use coordinates from an earlier screen. Each admitted action now consumes its snapshot.
  All ten duplicate requests in the navigation test returned HTTP 409. No automatic input retry occurs.
- The first prototype lost a draft when a user collapsed the panel. Browser tests now check draft retention and export after a device switch.

The exported file matched the example byte for byte.
The same file completed both checks at 324 × 720, 460 × 1,024, 576 × 1,280 and 920 × 2,048.
Each resolution change created a new device session. All four requests with a previous snapshot returned HTTP 409.

## Next work in priority order

| Priority | Change | Acceptance test |
| --- | --- | --- |
| 1 | Qualify the observer before enabling it by default. Android platform methods vary by release. | Compare text, checks, bounds and action results on a physical phone, several Android versions and a Compose app. Check dialogs, keyboards, rotation, secondary displays and another automation client. |
| 2 | Make failed flows easy to diagnose. Add an optional local failure report with the step, changed labels and timing. | A failed check saves one report. Require explicit consent for screenshots or app text. Never include credentials. |
| 3 | Measure late viewers and recover silent browser decoder stalls. | Use a 600-frame group and random join offsets. Measure first canvas draw and existing viewer gaps. Bound the queue when the decoder accepts chunks without output. See [issue 247](https://github.com/jiunshinn/serve-emu/issues/247). |
| 4 | Store quality with the device generation and give each serial one owner. | Hold old-device cleanup open. Check that a new device receives its own defaults. Select an open pinned stream without starting a second encoder. See [issue 241](https://github.com/jiunshinn/serve-emu/issues/241). |
| 5 | Bound stalled background work and replay delays. | Check that a long multipart epilogue releases its upload slot. Replay the first retained action immediately after eviction. See [issue 237](https://github.com/jiunshinn/serve-emu/issues/237) and [issue 249](https://github.com/jiunshinn/serve-emu/issues/249). |

The previous [audit](https://github.com/jiunshinn/serve-emu/issues/257) used an earlier commit.
The current video pipeline already bypasses the control reader for host capture.
The recorder already copies both active history arrays. Check those fixes before scheduling work on issues 234 and 235.

## Reproduce the results

Use the same static screen for both readers. Stop other automation clients and the server before each benchmark.
Replace the serial with the test device serial.

```sh
bun run --filter serve-emu build:observer
bun run --filter serve-emu bench:agent --serial emulator-5554 --samples 30
bun run --filter serve-emu bench:stream
```

For the flow test, start the server with the default reader. Open Settings in English.
Run the following command five times. Then restart the server with the observer and repeat.

```sh
time bun run packages/serve-emu/src/cli.ts run packages/serve-emu/docs/examples/settings-apps.json -s emulator-5554
```

Keep the time for the entire command. The per-step JSON excludes the initial observation and CLI startup.
