# Backend benchmarks

## Agent inspection

The Inbox APK shows a review queue with 15 text labels. Its button changes the report status and color.
The Python client uses the serve-emu HTTP API on loopback. It runs these steps in sequence.

1. Read a full PNG from `GET /api/screenshot`.
2. Read a fresh tree from `GET /api/accessibility`. Check the report status and button label.
3. Tap the enabled button by label with `POST /api/accessibility/tap`.
4. Read the tree immediately. Wait 100 ms after each unsuccessful read until the new status and button label appear.
5. Read a second PNG. Retry immediately if it still shows the old status color.

After each workflow, the client times a repeat tree read and a separate `?format=base64` screenshot.
Times include response transfer and JSON parsing. The workflow timer ends at receipt of the first correct final PNG.
It includes the transfer and decoding of rejected frames. It excludes the successful decode and the other image checks.
Earlier runs required the first final PNG to show the new status. All their recorded trials passed that check.
It rejects a trial if the initial tree came from the previous trial or the state checks fail.

### PR benchmark on top of `afb1766`

The test used `--fast-inspection --isolate` for 20 pairs. It excluded one warmup per backend.
Both backends ran first ten times. The timer excluded a 2.6-second pause between workflows.
The current selector endpoint checks a fresh tree before dispatch. On scrcpy it also requests the Android display size.

| Operation | scrcpy median (ms) | apksim median (ms) | scrcpy p95 (ms) | apksim p95 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Initial PNG | 25.9 | 63.1 | 28.9 | 65.2 |
| Fresh tree | 5.9 | 21.7 | 6.9 | 24.9 |
| Tap by label | 37.0 | 22.8 | 40.2 | 25.1 |
| Verify the changed tree | 46.6 | 35.2 | 63.2 | 44.1 |
| Correct final PNG | 65.6 | 58.4 | 98.3 | 73.6 |
| **Full workflow** | 182.7 | 203.4 | 235.0 | 221.8 |
| Separate repeat tree read | 26.5 | 28.6 | 82.6 | 38.2 |
| Separate base64 screenshot | 65.1 | 57.0 | 81.7 | 59.9 |

The scrcpy backend finished first in 17 of 20 pairs. Both backends verified all 20 state changes.
The first PNG took 361.1 ms with scrcpy and 81.5 ms with apksim. The scrcpy time includes helper startup.
See the [raw trials](agent-results-pr.jsonl) for all retries, warmups and summaries.

## Earlier prototype results

The remaining tables describe the prototype before integration with the newer server.
The selector checks and standard tree cache have since changed.

### Fast inspection compared with apksim

Use this comparison for an agent that runs one workflow at a time.
The client used `--fast-inspection --isolate` and paused for 2.6 seconds between all workflows, including backend switches.
Each backend ran first ten times. The timer excluded the pause. All times use milliseconds.

| Operation | scrcpy median | apksim median | scrcpy p95 | apksim p95 |
| --- | ---: | ---: | ---: | ---: |
| Initial PNG | 25.2 | 63.1 | 26.8 | 64.8 |
| Fresh tree | 5.9 | 22.6 | 6.4 | 25.0 |
| Tap by label | 26.4 | 23.9 | 27.9 | 26.1 |
| Wait for the changed tree | 47.4 | 35.4 | 87.0 | 45.5 |
| Correct final PNG | 63.0 | 57.7 | 95.3 | 63.1 |
| **Full workflow** | **173.8** | **200.5** | **207.2** | **217.7** |
| Separate repeat tree read | 27.0 | 28.6 | 72.0 | 39.4 |
| Separate base64 screenshot | 59.2 | 56.2 | 73.0 | 59.8 |

The scrcpy backend finished first in 17 of 20 pairs. Its median workflow took 13.3% less time.
Both backends returned the correct final PNG on the first attempt in every measured trial.
One scrcpy trial needed a second tree read. The workflow time includes that wait.
The first scrcpy screenshot started the helper and took 300.7 ms. The first apksim screenshot took 83.5 ms.
The scrcpy warmup needed two attempts to capture the changed state.
Each startup time comes from one warmup. See the [paired trials and summaries](agent-results-isolated.jsonl).

### Screenshot comparison with the original trial order

Both scrcpy runs used the same fast tree reader, APK and Android 35 emulator.
The [standard screenshot run](agent-results-screencap.jsonl) used `--fast-accessibility`.
The [optimized run](agent-results-inspection.jsonl) used `--fast-inspection`.
The table gives milliseconds for 20 measured trials per configuration.

| Operation | Standard median | Fast median | Standard p95 | Fast p95 |
| --- | ---: | ---: | ---: | ---: |
| Initial PNG | 133.9 | 24.6 | 144.5 | 29.7 |
| Fresh tree | 6.45 | 6.48 | 7.44 | 7.74 |
| Tap by label | 26.8 | 27.2 | 29.1 | 29.4 |
| Wait for the changed tree | 58.4 | 57.4 | 88.0 | 130.3 |
| Correct final PNG | 318.0 | 77.6 | 403.7 | 115.9 |
| **Full workflow** | **558.6** | **199.2** | **644.5** | **265.8** |
| Separate base64 screenshot | 319.1 | 65.6 | 352.4 | 84.9 |

The faster screenshots cut median workflow time by 64%. The helper took a fresh screenshot for each request.
The server used the fast path for all PNG and base64 captures in the optimized run.
Without a delay, 7 of 20 scrcpy trials needed a second capture to see the new status color.
See the [initial experiment](agent-results-no-wait.jsonl).
With the 50 ms minimum interval from tap completion, one trial needed a second capture.
This interval includes any time the agent spends reading the tree. Asynchronous changes can still take longer.

The original timing rules allowed one backend to start immediately after the other.
In the optimized run, apksim took a median of 195 ms when it ran first and 350 ms when it ran second.
Its combined median of 248 ms reflects this order effect. Use the run with a pause between trials to compare backends.

### Earlier fast scrcpy tree reader compared with apksim

The median fresh read on the initial screen fell from 1,980 ms with the standard dump to 6.58 ms with the fast reader.
The fast reader was 3.36 times faster than apksim on this screen.
The first request started the helper and took 202 ms. The first apksim read took 76 ms.
These two warmup values each represent one observation. The table excludes warmup and reports milliseconds.

| Operation | Fast scrcpy median | apksim median | Fast scrcpy p95 | apksim p95 |
| --- | ---: | ---: | ---: | ---: |
| Initial PNG | 135.2 | 63.2 | 144.7 | 104.7 |
| **Fresh tree** | **6.58** | **22.10** | **8.94** | **25.74** |
| Tap by label | 27.5 | 24.0 | 29.5 | 26.9 |
| Wait for the changed tree | 58.2 | 35.7 | 95.6 | 42.2 |
| Final PNG | 307.5 | 63.1 | 405.9 | 73.7 |
| **Full workflow** | **546.9** | **211.0** | **651.5** | **258.9** |
| Separate base64 screenshot | 323.2 | 58.7 | 417.6 | 67.7 |
| Separate repeat tree read | 23.5 | 29.2 | 46.1 | 36.6 |

The helper clears Android's node cache and reads the active window through one persistent ADB shell process.
Neither backend reused a completed tree for a selector tap or a repeat read.
The first read after each tap showed the new button label and status in all 40 measured workflows.
The fast reader can capture an intermediate state during a UI update.
The client now checks the entire expected state before it stops polling. Earlier runs checked the button immediately after polling.

The full scrcpy workflow took 87.6% less time than the earlier run with cache invalidation.
The final PNG took longer than before. The client now captures it much sooner after the tap.
The two screenshots account for most of the remaining gap. The apksim workflow was 2.59 times faster.
See the [fast reader trials](agent-results-fast.jsonl) for timings and the exact helper hash.

### Standard dump after clearing the scrcpy cache on tap

Clearing the cache reduced the scrcpy median from 6.79 to 4.43 seconds (34.8%).
The median gap between backends fell from 6.59 to 4.22 seconds.
This change closed about 36% of the original gap. The two runs used the same APK, image, display and trial order.

The first scrcpy read after each tap showed the new status in all 20 trials.
The original run returned 25 stale replies per trial. The separate repeat reads still hit the cache in all 20 trials.
The selector used the initial tree each time. The two fresh UI Automator dumps account for most of the remaining difference.

All times use milliseconds. The ratio divides the scrcpy median by the apksim median.

| Operation | scrcpy median | apksim median | scrcpy p95 | apksim p95 | Median ratio |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial PNG | 134.0 | 61.9 | 141.5 | 64.8 | 2.16× |
| Fresh tree | 1,980.0 | 22.1 | 1,986.5 | 26.0 | 89.77× |
| Tap by label | 21.4 | 23.3 | 22.3 | 26.8 | 0.92× |
| Wait for the changed tree | 2,149.1 | 35.0 | 2,200.0 | 45.4 | 61.43× |
| Final PNG | 135.2 | 58.4 | 144.1 | 59.9 | 2.32× |
| **Full workflow** | **4,426.7** | **202.2** | **4,479.5** | **216.5** | **21.90×** |
| Separate base64 screenshot | 129.9 | 56.5 | 142.1 | 61.1 | 2.30× |
| Separate repeat tree read | 0.34 | 32.2 | 0.39 | 37.2 | 0.011× |

See the [new measurements](agent-results-after-tap.jsonl) for each trial.

### Original results before cache invalidation

The median workflow took 6.59 seconds less with apksim. The largest saving came from verifying the change after the tap.
All times below use milliseconds. The last column divides the scrcpy median by the apksim median.

| Operation | scrcpy median | apksim median | scrcpy p95 | apksim p95 | Median ratio |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial PNG | 135.5 | 60.9 | 165.6 | 66.5 | 2.22× |
| Fresh tree | 1,982.1 | 22.3 | 2,028.4 | 26.2 | 88.85× |
| Tap by label | 21.3 | 22.7 | 22.1 | 25.8 | 0.94× |
| Wait for the changed tree | 4,509.6 | 34.7 | 4,553.9 | 45.9 | 130.03× |
| Final PNG | 133.9 | 58.3 | 154.3 | 64.9 | 2.30× |
| **Full workflow** | **6,785.6** | **199.7** | **6,871.4** | **221.1** | **33.98×** |
| Separate base64 screenshot | 131.7 | 57.1 | 155.5 | 60.9 | 2.31× |
| Separate repeat tree read | 0.34 | 30.2 | 0.40 | 36.9 | 0.011× |

The client measured each workflow from start to finish. Each p95 uses the 19th smallest of 20 values.
See the [raw results](agent-results.jsonl) for the APK hash, image digest, warmups (round zero), trials and summaries.

### Agent test conditions

The test ran on Linux x86_64 with an AMD Ryzen 7 PRO 5850U and Bun 1.4.4.
Both backends ran the same APK at 822 × 1782 pixels. The Android 35 emulator used KVM and SwiftShader.
The scrcpy 4.0 backend used ADB for the standard commands or a persistent helper. The apksim 0.101.0 backend ran in Docker.
No browser or video client connected during the test.

The client excluded one warmup per backend and measured 20 trials each. Each backend approved and reopened the report ten times.
The client ran one trial at a time and balanced the order across groups of four rounds.
Each workflow started a new HTTP connection. Before each trial, the client allowed 2.6 seconds since the last tree read.
The timer excluded this wait, session startup and model inference.

The earlier prototype cached a tree for up to 2.5 seconds. A selector tap could reuse that tree.
The original server kept the tree after a tap. The updated server clears it when the tap completes.
Both runs include the time to wait for a changed tree and the next UI Automator dump.
The apksim backend starts a fresh dump after each completed read. It also checks the selector against a new tree.
Both backends exposed the same label count across different window structures.
Other APKs, hosts and cache settings can change the results.

The current server uses a five-second cache for standard GET requests. Selector taps always read a fresh tree.
The client allows at least 5.1 seconds between standard scrcpy trials. Both fast modes bypass the cache.

### Reproduce the agent benchmark on Linux

Use a disposable, unlocked Android emulator. These commands change its display and install the test APK.
Use Bun, Docker, JDK 21, Android SDK platform 36, build tools 36.0.0, Python 3.9+ and Pillow.
Set `ANDROID_HOME` if the SDK is outside `~/Android/Sdk`.

```sh
# From the repository root
bun install
bun run build
cd packages/serve-emu
apk=$(bash bench/build.sh inbox)
image=ghcr.io/aglose/apksim@sha256:efc744084937aa2a6cc923916c1e9bd8b9f26482b026eb4515ec568bd7b9d7d0
docker pull "$image"
adb devices
# Set this to the disposable emulator serial.
serial=emulator-5586
adb -s "$serial" shell wm size 822x1782
adb -s "$serial" shell wm density 320
adb -s "$serial" shell wm dismiss-keyguard
adb -s "$serial" install --no-incremental "$apk"
python3 bench/agent.py "$apk" "$serial" "$image" > /tmp/inbox-results.jsonl
# Use the same APK and emulator for the fast reader comparison.
python3 bench/agent.py "$apk" "$serial" "$image" --fast-accessibility > /tmp/inbox-fast.jsonl
python3 bench/agent.py "$apk" "$serial" "$image" --fast-inspection > /tmp/inbox-inspection.jsonl
# Allow the previous app to finish rendering before either backend starts a trial.
python3 bench/agent.py "$apk" "$serial" "$image" --fast-inspection --isolate > /tmp/inbox-isolated.jsonl
```

Close system dialogs before the run. Keep the emulator awake. Use `--rounds` to change the sample count.
The client checks the installed APK hash and stops the app after the test.
Discard the test emulator after the run. Each build uses a new signing key.

The fast benchmark uses the bundled `vendor/tree-reader.dex` on Android 14 or later.
It records the helper hash and checks that selector taps and repeat reads use fresh trees.
With `--fast-inspection`, it also checks the capture header on every PNG and base64 request. A fallback fails the run.
To rebuild the helper from `android/TreeReader.java`, run `bash scripts/build-tree-reader.sh` from `packages/serve-emu`.

## Browser benchmark

The Pulse APK changes the entire screen from red to green on each pointer press. The next press restores red.
Playwright reads the center pixel of the real browser canvas on each animation frame.

### Local browser results

Linux x86_64, Bun 1.4.4, Chromium 153.0.8010.12, 822 × 1782 pixels, 60 fps cap, 8 Mbps target.
The Android 35 AVD used KVM and SwiftShader. The apksim 0.101.0 image used the following digest.

```text
ghcr.io/aglose/apksim@sha256:efc744084937aa2a6cc923916c1e9bd8b9f26482b026eb4515ec568bd7b9d7d0
```

| Metric | scrcpy 4.0 | apksim in Docker |
| --- | ---: | ---: |
| Median time to CLI URL | 1,366 ms | 1,594 ms |
| Median time to first red canvas | 1,710 ms | 1,747 ms |
| Range to first red canvas | 1,416–1,778 ms | 1,253–1,885 ms |
| Median press to canvas change | 110 ms | 40 ms |
| 95th percentile press to canvas change | 203 ms | 66 ms |
| Median runtime RSS | 4,571 MiB | 223 MiB |

Five rounds alternated the launch order. Each launch received ten presses.
The latency percentiles use all 50 presses per backend. The browser measures time from pointerdown to the first matching canvas sample.
Sampling includes browser scheduling and pixel readback. It excludes physical display delay.

Both paths start a new CLI process and browser page. Chromium is already running.
For scrcpy the clock starts before the Android activity launch on a booted emulator with the APK installed and stopped.
For apksim the clock starts before the CLI launches a fresh container from a local image.
The URL indicates server readiness. Each backend can reach that point at a different stage of video startup.
Use the first red canvas to compare startup. The ranges overlap.

RSS measures the QEMU process or the sum of processes in the container 500 ms after the first red sample.
This includes the entire guest for QEMU. Shared pages can count more than once.
The figures exclude the browser, Bun server and Docker daemon.
This small app tests the input and video path. Complex apps can give different results.

### Reproduce the browser benchmark on Linux

Use a disposable, unlocked AVD. These commands change its display settings and install a test app.
Use Node 22+, Bun, Docker, JDK 21, Android SDK platform 36, and build tools 36.0.0.
Set ANDROID_HOME if the SDK is outside ~/Android/Sdk.

```sh
# From the repository root
bun install
bun run build
cd packages/serve-emu
bunx playwright install chromium
apk=$(bash bench/build.sh)
image=ghcr.io/aglose/apksim@sha256:efc744084937aa2a6cc923916c1e9bd8b9f26482b026eb4515ec568bd7b9d7d0
docker pull "$image"

# Replace both values with the test emulator serial and its QEMU PID.
adb devices
ps -eo pid,args | grep '[q]emu-system'
serial=emulator-5586
pid=12345
adb -s "$serial" install "$apk"
adb -s "$serial" shell wm size 822x1782
adb -s "$serial" shell wm density 320
adb -s "$serial" shell wm dismiss-keyguard
node bench/compare.mjs "$apk" "$serial" "$image" "$pid"
```

The script prints one JSON record per launch and a summary per backend.
Set ROUNDS and TAPS to change the sample counts. Close any Android system dialogs before starting.
Discard the disposable AVD after the test. The build script generates a temporary signing key for each build.
