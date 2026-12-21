# Reproduce a checkout layout bug on an Android phone and foldable

This tiny offline app has an intentional layout bug: **Continue** has a fixed horizontal position. It falls outside the checkout card on a narrow phone, but fits on the unfolded foldable. This is a visual QA exercise, not a payment flow.

## 1. Prepare two emulators

- In Android Studio's Device Manager, boot a portrait phone AVD (for example, Pixel 8) and a foldable AVD (for example, Pixel Fold). Finish initial setup, unlock both, and unfold the foldable. Use a phone with a width of at most 450 dp and an unfolded device at least 580 dp wide for the expected result.
- Install Bun 1.3.13+ and put Android platform-tools (`adb`) on your PATH. Use Chrome or Edge for the live grid.
- Run `adb devices -l` to find both serials. Confirm which serial belongs to which AVD with `adb -s SERIAL emu avd name`. Both should show state `device`, not `offline`.

## 2. Serve the devices

Run the demo against the [v0.2.0 GitHub release](https://github.com/jiunshinn/serve-emu/releases/tag/v0.2.0). From the **repository root**, create a separate checkout of that tag without switching branches in this checkout. With both emulators online, the CLI requires `-s` to select the primary device. Replace `emulator-5554` with your phone serial.

```sh
git fetch https://github.com/jiunshinn/serve-emu.git tag v0.2.0
git worktree add --detach ../serve-emu-v0.2.0 v0.2.0
cd ../serve-emu-v0.2.0
bun install --frozen-lockfile
bun run --filter serve-emu setup
bun run packages/serve-emu/src/cli.ts -s emulator-5554
```

The grid streams every online device and can change its stream quality. Check `adb devices -l` again. If other devices are online, skip the grid and go directly to step 3. The capture script only targets the two serials you supply.

If only the two demo emulators are online, open [the live grid](http://127.0.0.1:3300/grid). The two devices stream side by side. Clicking a tile opens that device's controls. Commands in this demo target each serial **separately**, not with synchronized input.

## 3. Capture the same screen on both devices

From a second terminal at the original checkout (the one with this demo), substitute your two serials in phone, foldable order:

```sh
bash examples/phone-foldable/run.sh emulator-5554 emulator-5556
```

The script installs the bundled fixture APK on each emulator, opens `serveemu-demo://checkout` via the device-specific serve-emu API, and saves `serve-emu-demo-output/phone.png` and `serve-emu-demo-output/foldable.png`. Check both images: **Checkout** and **£24.00** should appear in each. **Continue** should be missing on the phone and fully visible on the unfolded foldable.

If both views look the same, check that the foldable is actually using its large inner display, neither device is in split-screen, and the serials are in the right order. If an emulator shows its lock screen, unlock it and rerun. If you rebuilt the APK with a different debug key, uninstall only the demo app from the selected emulators before rerunning.

### Copy-paste prompt for Codex, Claude Code, or Cursor

> Run the phone/foldable QA example in this repo. I have started serve-emu on 127.0.0.1:3300. Use PHONE_SERIAL for the phone and FOLDABLE_SERIAL for the unfolded foldable. First confirm both serials are available. Run `bash examples/phone-foldable/run.sh PHONE_SERIAL FOLDABLE_SERIAL`, then open both PNGs from `serve-emu-demo-output/`. Report which screenshot shows the Continue button and include both file paths. If the screenshots don't show Checkout on both, report the blocker instead of reporting a pass. Don't touch other devices.

Replace both placeholders before sending the prompt. You can run the script yourself without an agent.

### Rebuild or remove the demo APK

The bundled APK is signed with a throwaway debug key. It comes from the [manifest](AndroidManifest.xml) and [single Java activity](CheckoutActivity.java) in this folder and requests no permissions. To build your own copy, set `ANDROID_HOME`, use a JDK 17+, install SDK Platform 35 and Build-Tools 35.0.0, then run this from the repo root:

```sh
bash examples/phone-foldable/build.sh examples/phone-foldable/phone-foldable-demo.apk
```

Each rebuild generates a fresh debug key, so it isn't byte-identical to the bundled APK. To clean up the demo, run `adb -s SERIAL uninstall dev.serveemu.demo` once for each of the two emulators.
