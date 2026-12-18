#!/usr/bin/env bash
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
if [[ -z "$sdk" ]]; then
  echo "Set ANDROID_HOME to the Android SDK directory." >&2
  exit 1
fi
tools="$sdk/build-tools/35.0.0"
android_jar="$sdk/platforms/android-35/android.jar"
if [[ ! -f "$android_jar" || ! -x "$tools/aapt2" || ! -x "$tools/d8" ]]; then
  echo 'Install SDK packages platforms;android-35 and build-tools;35.0.0.' >&2
  exit 1
fi
if [[ -n "${JAVA_HOME:-}" ]]; then
  export PATH="$JAVA_HOME/bin:$PATH"
fi
for cmd in java javac keytool zip; do
  command -v "$cmd" >/dev/null || { echo "Missing $cmd. Use JDK 17+ and install zip." >&2; exit 1; }
done

# The bundled fixture is for convenience. Rebuilds use a local debug key, not a release key.
out="${1:-$PWD/phone-foldable-demo.apk}"
[[ "$out" == /* ]] || out="$PWD/$out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/classes"
"$tools/aapt2" link -I "$android_jar" --manifest "$here/AndroidManifest.xml" -o "$work/unsigned.apk"
javac --release 8 -cp "$android_jar" -d "$work/classes" "$here/CheckoutActivity.java"
"$tools/d8" --lib "$android_jar" --min-api 23 --output "$work" \
  "$work/classes/dev/serveemu/demo/CheckoutActivity.class"
(cd "$work" && zip -q -j unsigned.apk classes.dex)
"$tools/zipalign" -f 4 "$work/unsigned.apk" "$work/aligned.apk"
keytool -genkeypair -keystore "$work/demo.jks" -storetype JKS -alias demo \
  -storepass android -keypass android -keyalg RSA -keysize 2048 -validity 3650 \
  -dname 'CN=serve-emu local QA fixture' >/dev/null 2>&1
"$tools/apksigner" sign --ks "$work/demo.jks" --ks-key-alias demo \
  --ks-pass pass:android --key-pass pass:android --v4-signing-enabled false \
  --out "$out" "$work/aligned.apk"
"$tools/apksigner" verify "$out"
printf 'Built %s\n' "$out"
