#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || "$1" == "$2" ]]; then
  echo "Usage: bash examples/phone-foldable/run.sh <phone-serial> <unfolded-foldable-serial>" >&2
  exit 2
fi
for serial in "$@"; do
  if [[ ! "$serial" =~ ^emulator-[0-9]+$ ]]; then
    echo "Use two emulator serials from adb devices; this demo does not install apps on physical devices." >&2
    exit 2
  fi
done
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
apk="$here/phone-foldable-demo.apk"
[[ -f "$apk" ]] || { echo "Missing fixture APK; see $here/README.md to build it." >&2; exit 1; }
base=http://127.0.0.1:3300
out="$PWD/serve-emu-demo-output"
mkdir -p "$out"
request() { curl --noproxy 127.0.0.1 --fail --silent --show-error --max-time "${SERVE_EMU_DEMO_TIMEOUT:-90}" "$@"; }

# Validate both devices before installing anything.
for serial in "$@"; do
  request "$base/d/$serial/health" >/dev/null
done
capture() {
  local serial="$1" name="$2" target="$base/d/$1"
  printf 'Installing and opening the checkout on %s (%s)\n' "$name" "$serial"
  request -F "apk=@$apk" "$target/api/apps/install" >/dev/null
  request -H 'Content-Type: application/json' \
    -d '{"url":"serveemu-demo://checkout","packageName":"dev.serveemu.demo"}' \
    "$target/api/deep-link" >/dev/null
  # The launch waits for Android; give the first frame a moment to draw.
  sleep 1
  request "$target/api/screenshot" -o "$out/$name.png.tmp"
  mv "$out/$name.png.tmp" "$out/$name.png"
  printf 'Saved %s\n' "$out/$name.png"
}
capture "$1" phone
capture "$2" foldable
printf 'Open %s/grid and compare phone.png and foldable.png.\n' "$base"
