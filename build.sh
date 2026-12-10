#!/bin/zsh
# Builds dist/EdgeTint.app plus a .dmg and .zip for sharing, using only tools that
# ship with macOS (no Xcode needed). Usage: ./build.sh
set -euo pipefail

ROOT=${0:A:h}
VERSION=$(sed -nE "s/^var VERSION = '([^']+)';.*/\1/p" "$ROOT/edgetint.js")
BUNDLE_ID="app.edgetint.EdgeTint"
BUILD="$ROOT/build"
DIST="$ROOT/dist"
APP="$DIST/EdgeTint.app"

[[ -n $VERSION ]] || { echo "could not read VERSION from edgetint.js"; exit 1; }
rm -rf "$BUILD" "$DIST"
mkdir -p "$BUILD" "$DIST"

echo "› icon"
osascript -l JavaScript "$ROOT/packaging/make-icon.js" "$BUILD/icon_1024.png" >/dev/null
ICONSET="$BUILD/EdgeTint.iconset"
mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s "$BUILD/icon_1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$BUILD/icon_1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$BUILD/EdgeTint.icns"

echo "› app bundle (stay-open JavaScript applet)"
osacompile -l JavaScript -s -o "$APP" "$ROOT/edgetint.js"
cp "$BUILD/EdgeTint.icns" "$APP/Contents/Resources/applet.icns"

if command -v swiftc >/dev/null 2>&1 && [[ -f "$ROOT/packaging/edge-luma.swift" ]]; then
  echo "› adaptive screen helper (edge-luma)"
  ARCH=$(uname -m)
  swiftc -O -parse-as-library -target "${ARCH}-apple-macos14.0" \
    "$ROOT/packaging/edge-luma.swift" -o "$APP/Contents/Resources/edge-luma"
fi
PL="$APP/Contents/Info.plist"
plutil -replace CFBundleIdentifier -string "$BUNDLE_ID" "$PL"
plutil -replace CFBundleName -string "EdgeTint" "$PL"
plutil -replace CFBundleDisplayName -string "EdgeTint" "$PL"
plutil -replace CFBundleShortVersionString -string "$VERSION" "$PL"
plutil -replace CFBundleVersion -string "$VERSION" "$PL"
plutil -replace LSUIElement -bool YES "$PL"                      # menu bar app: no Dock icon
plutil -replace LSMinimumSystemVersion -string "11.0" "$PL"
plutil -replace NSHumanReadableCopyright -string "Counter-tints the pink edges of iMac 5K displays." "$PL"

echo "› ad-hoc signature"
xattr -cr "$APP"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

echo "› disk image + zip"
STAGE="$BUILD/dmg"
mkdir -p "$STAGE"
ditto "$APP" "$STAGE/EdgeTint.app"
ln -s /Applications "$STAGE/Applications"
cp "$ROOT/packaging/Read Me.txt" "$STAGE/Read Me.txt"
hdiutil create -volname "EdgeTint $VERSION" -srcfolder "$STAGE" -ov -format UDZO "$DIST/EdgeTint-$VERSION.dmg" >/dev/null
(cd "$DIST" && ditto -c -k --keepParent EdgeTint.app "EdgeTint-$VERSION.zip")

echo "✓ done"
ls -lh "$DIST"
