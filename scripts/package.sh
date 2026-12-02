#!/usr/bin/env bash
# Build the release tarball: dist/slimdev-macos-arm64.tar.gz and its .sha256.
# Layout inside: slimdev/{bin/slimdev, Slimdev.app, skill/, user-level/, install.sh, LICENSE, README.md}
set -euo pipefail
cd "$(dirname "$0")/.."
bun install --frozen-lockfile >/dev/null
bun test
bun run build

stage="build/package/slimdev"
rm -rf build/package && mkdir -p "$stage/bin"
cp dist/slimdev "$stage/bin/"
cp -R skill user-level "$stage/"
cp install.sh LICENSE README.md CHANGELOG.md "$stage/"

app="$stage/Slimdev.app"
mkdir -p "$app/Contents/MacOS"
cp mac/Info.plist "$app/Contents/"
swiftc -O -swift-version 5 mac/main.swift -o "$app/Contents/MacOS/Slimdev"
codesign --force -s - "$app"

out="dist/slimdev-macos-arm64.tar.gz"
tar -czf "$out" -C build/package slimdev
(cd dist && shasum -a 256 "$(basename "$out")" > "$(basename "$out").sha256")
echo "$out"
cat "$out.sha256"
