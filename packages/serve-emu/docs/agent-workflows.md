# Agent workflows

An agent can read an Android screen, select a named target and check the result of one action.
A browser user can save these steps as JSON. The CLI can repeat them on another device with the same app and labels.

## Try it in the browser

Start the server on a test device. Open the preview URL.

1. Open the **Agent** panel and select **Read screen**.
2. Select **Record flow** to collect verified steps in this panel.
3. Filter the list by name, role, resource ID or reference.
4. Select an element. Enter text that you expect on the next screen.
5. Select **Tap**. Check the result before you continue.
6. Use **Back** in the Agent panel for a return step.
7. Select **Save flow** to download `agent-flow.json`.

The draft stays in memory when you collapse the panel. Save before you reload or leave the page.
A device change or an uncertain action stops recording. Save the verified steps before you start a new flow.
If the server confirms it rejected a step before input, read the screen again and continue the same draft.
The file contains app identifiers, element labels and expected text. Inspect it before you share it.
Only the panel's verified actions enter the file. Canvas input and other tools do not enter this flow.

## Run a saved flow

Use a running server. Replace the serial with the one for your device.
The CLI accepts a server origin with `--url`. Set `SERVE_EMU_TOKEN` for a server that requires a token.
Only send the token to a server you trust.

```sh
serve-emu run agent-flow.json -s emulator-5554 --url http://127.0.0.1:3300
```

From a checkout, open the English Android Settings home screen.
The [example flow](examples/settings-apps.json) opens Apps, checks for Default apps and returns to Settings.

```sh
bun run packages/serve-emu/src/cli.ts run packages/serve-emu/docs/examples/settings-apps.json -s emulator-5554
```

A flow contains `version: 1` and 1–100 steps. The file limit is 1 MiB.
Each step specifies the current `packageName`, an `action`, and an optional `waitFor` and `timeoutMs`.
A tap requires a name or resource ID. The optional role narrows the match.

```json
{
  "version": 1,
  "steps": [
    {
      "packageName": "com.android.settings",
      "action": { "type": "tap", "name": "Apps", "role": "TextView" },
      "waitFor": { "text": "Default apps" }
    }
  ]
}
```

The runner validates all steps before its first request. It reads one initial observation.
Each successful step supplies the next observation. The runner uses the new references for that screen.
It stops on an app mismatch, an ambiguous or disabled target, an incomplete target list or a failed check.
It returns a nonzero exit code on failure. Success prints JSON with step numbers, action types, results and durations.
The runner never retries input. Check the screen before you repeat a failed flow.

## Use the API directly

The usual authentication and `/d/<serial>` prefix apply to all three endpoints.
All response examples use a server on loopback.

```sh
BASE=http://127.0.0.1:3300
curl -fsS "$BASE/api/agent/observe"
```

`GET /api/agent/observe` requests a fresh Android tree. Concurrent readers can share the same capture.
The response includes `serial`, `generation`, `snapshot`, `capturedAt`, `source`, `packageName`, `elements` and `truncated`.
The source is `uiautomator` by default or `observer` with the optional helper.
Each element has a local `ref`, a short class name in `role` and a `name` from text or content description.
A named child can represent a tap target inside a clickable parent.
The response can include a resource ID, a disabled flag and the checked, focused or selected state.
The server limits the list to 200 elements and each label to 160 UTF-16 code units.
The `truncated` flag identifies an incomplete list or package name. Portable taps require both to be complete.
The `shortened` flag marks an element with a shortened name, role or resource ID.
Portable taps cannot select that element. Other targets remain available.
The list includes unnamed elements with resource IDs so the runner can detect duplicate matches.

Use the snapshot ID and element reference together. The next example selects a unique Apps label with `jq`.

```sh
view=$(curl -fsS "$BASE/api/agent/observe")
body=$(printf '%s' "$view" | jq -ce '
  [.elements[] | select(.name == "Apps" and .role == "TextView")] as $hits
  | select(.packageName == "com.android.settings" and (.truncated | not) and ($hits | length) == 1)
  | {snapshot, action:{type:"tap",ref:$hits[0].ref}, waitFor:{text:"Default apps"}}')
test -n "$body" && curl -fsS "$BASE/api/agent/act" -H 'Content-Type: application/json' -d "$body"
```

`POST /api/agent/act` accepts a snapshot ID and one action.
The action types are `tap` with a reference, `back`, `home`, `recents`, `text` and `swipe`.
A swipe uses normalized `x1`, `y1`, `x2`, `y2` and an optional `durationMs`.
Text must contain 1–300 UTF-8 bytes. Android keyboard support varies by character.
The server excludes these actions from session history unless you specify `record: true`.
A recorded tap stores coordinates. Use a portable flow for named targets.

The server checks the screen again before dispatch. A snapshot expires after 60 seconds.
A different device session, new input, a display resize or a changed tree invalidates the reference.
A stale snapshot returns HTTP 409 with reason `stale-snapshot`. Read the screen again.
If the screen already matches `waitFor`, the action returns HTTP 409 with reason `already-matched`. It sends no input.
Use a selector that identifies a new result. Use the standalone wait to check the current screen.
Input in progress also returns HTTP 409. One admitted action consumes the snapshot.
The device can still change between the last check and the actual tap. Avoid concurrent control during a flow.

After a completed control write, `dispatched: true` confirms that the server sent the input.
Check `verification` to determine what the server observed.
The response includes `elapsedMs` and the most recent `observation`, or `null` if no observation is available.

| Verification | What the server observed |
| --- | --- |
| `matched` | A node now matches every field in `waitFor`. |
| `changed` | The tree changed. No explicit selector was supplied. |
| `timeout` | The verification deadline passed without confirmation. |
| `interrupted` | Another input, a session change or a disconnect interrupted verification. |
| `unavailable` | The server could not read the result. |

A screen change alone cannot prove that a particular task succeeded. Prefer a specific expected label or state.
After an action, the observer checks for a consistent result on two reads at least 100 ms apart.
An unrelated timer can change between reads. The server still checks the entire tree before sending input.
An empty capture cannot confirm an action. The server continues checking until it gets a valid result or reaches the deadline.
Android can keep layout nodes on a blank screen. Their resource IDs alone cannot confirm a screen change.
Use an explicit `waitFor` selector to check for a specific resource ID.
The default reader performs a slower Android dump and accepts one matching tree.
The verification timeout starts after the control write. It defaults to 5,000 ms and accepts 1–15,000 ms.
A timeout or lost response can follow a successful action. Check the result without sending more input.

```sh
curl -fsS "$BASE/api/agent/wait" -H 'Content-Type: application/json' \
  -d '{"waitFor":{"text":"Default apps"},"timeoutMs":5000}'
```

`POST /api/agent/wait` checks for any matching node. It returns `matched` or `timeout` with the latest observation.
It accepts the same matchers as `waitFor` in an action.
Use `text`, `contentDescription`, `resourceId`, `className` or `packageName` for exact matches.
Use `textContains`, `contentDescriptionContains` or `resourceIdContains` for substrings.
Use `clickable`, `enabled`, `checked`, `focused` or `selected` for boolean matches.
The server checks the full tree. Node IDs and indexes cannot identify a target across screens.
The older `POST /api/accessibility/tap` also reads a fresh tree before dispatch.
For a tap with the default reader, the server queries the native display size while Android reads the tree.
This prevents a small dialog from setting the scale for the entire screen.

## Enable the experimental Android observer

The default reader needs only the existing server prerequisites.
Build the optional helper in a source checkout with a JDK, Android SDK platform 34 or later and Android build tools.
The build uses `javac` and `d8`. Set `ANDROID_HOME` to the SDK directory.
The npm package does not ship the experimental JAR. Use only a JAR you trust.
The server executes it with Android shell privileges on each device that receives a screen read.

```sh
bun run --filter serve-emu build:observer
bun run packages/serve-emu/src/cli.ts -s emulator-5554 --agent-bridge packages/serve-emu/dist/serve-emu-observer.jar
```

On the first read, the server copies the JAR to a unique temporary path on the device.
A persistent ADB shell runs the observer. No APK installation or extra listening port is necessary.
The helper reads the active window through [Android UiAutomation](https://developer.android.com/reference/android/app/UiAutomation).
It uses Android platform interfaces for startup and display information. Different Android builds can change these interfaces.
Both the Agent and Accessibility panels share this reader. Other Android automation tools can compete for the same connection.
The helper exits after 60 idle seconds or when the device session closes. The server then requests JAR removal.
A disconnected device can retain a temporary file. Restart without `--agent-bridge` if the device does not support the helper.
The server does not switch readers automatically. This also applies to the original accessibility endpoints.
If Android returns a missing child, the observer rejects the incomplete tree. Test this behavior with WebViews, Compose and scrolling lists.

The helper clears the Android accessibility cache before each read. It tries grouped reads on API 33 and later.
It uses standard tree traversal when the grouped method is unavailable. It omits password text and descriptions.
When Android reports a window change, the helper requests synchronization with the window manager before the next read.
If that interface is unavailable, the helper waits up to 500 ms for an idle window.
On API 30 and later, the helper checks the [window display ID](https://developer.android.com/reference/android/view/accessibility/AccessibilityWindowInfo#getDisplayId()).
It refuses a window on another display. Use a single display with the default reader or an older Android version.
The helper limits replies to 1 MiB, traversal to 4,096 nodes and depth to 64.
The host retries a missing tree once after 40 ms. It never uses a partial tree for a tap.
A custom canvas can have little or no accessible content. Use a screenshot for visual checks.

## Measure fresh reads

Stop the server first. Keep a static screen open on the selected device.
The benchmark starts a private loopback server for each reader. It sends no device input.
It measures both readers through the same fresh endpoint. It reports the first read separately.
The benchmark compares the returned element lists and omits the speed ratio when they differ.

```sh
bun run --filter serve-emu bench:agent --serial emulator-5554 --samples 30
```

Compare action times separately. Application startup, animations and verification can dominate those times.
