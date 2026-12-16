#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../frontend"
if [[ "$BUNDLE" == dmg ]]; then
  [[ "$(uname -s)" == Darwin && -z "${GITHUB_ACTIONS:-}" ]]
  test -s dist/index.html
fi
config=$(mktemp -d .beta-config.XXXXXXXX)/beta.json
trap 'rm -f "$config"; rmdir "$(dirname "$config")"' EXIT
export BETA_CONFIG="$config"
[[ "$NFPROGRESS_BUILD_PROFILE" == beta ]]
if [[ "$BUNDLE" == nsis ]]; then
  printf '%s' "${TAURI_UPDATER_PUBLIC_KEY:?}" > "$config.pub"
  python ../scripts/create-tauri-release-config.py --version 6.0.2 --public-key-file "$config.pub" --output "$config"
  rm "$config.pub"
fi
node <<'JS'
const config = require('./src-tauri/tauri.conf.json')
const productName = 'worta Beta'
const overlay = process.env.BUNDLE === 'nsis' ? require('./' + process.env.BETA_CONFIG) : {}
if (overlay.plugins) overlay.plugins.updater.endpoints = ['https://worta.ru/app/beta/latest.json']
const csp = config.app.security.csp.replace('https://worta.ru;', 'https://worta.ru https://app.worta.ru;')
if (!csp.includes('https://app.worta.ru')) throw Error('Missing cloud endpoint')
require('fs').writeFileSync(process.env.BETA_CONFIG, JSON.stringify({
  ...(process.env.BUNDLE === 'dmg' ? { build: { beforeBuildCommand: '' } } : {}),
  productName, identifier: 'app.nfprogress.tracker.beta6',
  app: { windows: config.app.windows.map(w => ({ ...w, title: 'worta 6.0 beta 2' })), security: { csp } },
  ...overlay
}))
JS
if [[ "$BUNDLE" == nsis ]]; then
  NFPROGRESS_UPDATER_ENABLED=1 npm run tauri -- build --target "$TARGET" --bundles nsis --config "$config"
  exit 0
fi
[[ "$BUNDLE" == dmg ]]
platform=intel
if [[ "$TARGET" == aarch64-* ]]; then platform=arm64; fi
PACKAGE_NAME="worta-6.0.0-beta.2.1-macos-$platform"
ROOT_DIR="$(cd .. && pwd)"
STAGING_DIR="$(dirname "$config")"
DMG_PATH="$PWD/$STAGING_DIR/$PACKAGE_NAME.dmg"
ARTIFACT_PATH="src-tauri/target/$TARGET/release/bundle/$PACKAGE_NAME.zip"
trap 'rm -rf -- "$STAGING_DIR"' EXIT
NFPROGRESS_TAURI_FRONTEND_DIR="$PWD" bash ../scripts/build-tauri-dmg.sh "$TARGET" "$DMG_PATH"
mountpoint=$(mktemp -d)
hdiutil attach -nobrowse -readonly -mountpoint "$mountpoint" "$DMG_PATH"
trap 'hdiutil detach "$mountpoint"; rmdir "$mountpoint"; rm -rf -- "$STAGING_DIR"' EXIT
bash ../scripts/verify-tauri-macos-app.sh "$mountpoint/worta Beta.app" "$TARGET"
test "$(plutil -extract CFBundleIdentifier raw "$mountpoint/worta Beta.app/Contents/Info.plist")" = app.nfprogress.tracker.beta6
PACKAGE_DIR="$STAGING_DIR/$PACKAGE_NAME"
mkdir -p "$PACKAGE_DIR"
cp "$DMG_PATH" "$PACKAGE_DIR/"
cp "$ROOT_DIR/LICENSE" "$PACKAGE_DIR/LICENSE.txt"
cp "$ROOT_DIR/SOURCE_CODE.txt" "$PACKAGE_DIR/SOURCE_CODE.txt"
SOURCE_REVISION="$(git -C "$ROOT_DIR" rev-parse HEAD)"
{
  printf '\nРевизия сборки: %s\n' "$SOURCE_REVISION"
  printf 'Архив исходного кода: https://github.com/nevskyforever/worta/archive/%s.zip\n' "$SOURCE_REVISION"
} >> "$PACKAGE_DIR/SOURCE_CODE.txt"

# Replace the last archive only after packaging succeeds.
ditto -c -k --norsrc --keepParent "$PACKAGE_DIR" "$STAGING_DIR/$PACKAGE_NAME.zip"
mv -f -- "$STAGING_DIR/$PACKAGE_NAME.zip" "$ARTIFACT_PATH"

python3 ../scripts/verify-tauri-artifact.py "$ARTIFACT_PATH" "$GITHUB_SHA"
