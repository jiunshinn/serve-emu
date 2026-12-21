#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}
tools="$sdk/build-tools/${BUILD_TOOLS:-36.0.0}"
platform="$sdk/platforms/${PLATFORM:-android-36}/android.jar"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac --release 11 -g:none -classpath "$platform" -d "$out" android/TreeReader.java
"$tools/d8" --release --min-api 34 --lib "$platform" --output "$out" "$out/dev/serveemu/TreeReader.class"
mkdir -p vendor
cp "$out/classes.dex" vendor/tree-reader.dex
