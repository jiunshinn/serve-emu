#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}
tools="$sdk/build-tools/${BUILD_TOOLS:-36.0.0}"
platform="$sdk/platforms/${PLATFORM:-android-36}/android.jar"
out=$(mktemp -d)
case "${1:-pulse}" in
  pulse) activity=Pulse; package=bench ;;
  inbox) activity=Inbox; package=inbox ;;
  *) echo "Usage: bash build.sh [pulse|inbox]" >&2; exit 2 ;;
esac
name=${1:-pulse}
echo "Building $out/$name.apk" >&2
sed -e "s/dev\.serveemu\.bench/dev.serveemu.$package/" -e "s/\.Pulse/.$activity/" AndroidManifest.xml > "$out/AndroidManifest.xml"
"$tools/aapt2" link -I "$platform" --manifest "$out/AndroidManifest.xml" -o "$out/base.apk"
javac --release 8 -classpath "$platform" -d "$out" "$activity.java"
"$tools/d8" --min-api 26 --lib "$platform" --output "$out" "$out/dev/serveemu/$package/$activity.class"
cd "$out"
jar uf base.apk classes.dex
"$tools/zipalign" 4 base.apk aligned.apk
keytool -genkeypair -keystore test.jks -storepass benchmark -keypass benchmark -alias bench -keyalg RSA -dname CN=Benchmark -validity 30
"$tools/apksigner" sign --ks test.jks --ks-pass pass:benchmark --out "$name.apk" aligned.apk
echo "$out/$name.apk"
