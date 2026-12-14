#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../frontend"
config=$(mktemp -d .beta-config.XXXXXXXX)/beta.json
trap 'rm -f "$config"; rmdir "$(dirname "$config")"' EXIT
export BETA_CONFIG="$config"
node <<'JS'
const config = require('./src-tauri/tauri.conf.json')
const productName = 'worta 6.0 beta 1'
const csp = config.app.security.csp.replace('https://worta.ru;', 'https://worta.ru https://app.worta.ru;')
if (!csp.includes('https://app.worta.ru')) throw Error('Missing cloud endpoint')
require('fs').writeFileSync(process.env.BETA_CONFIG, JSON.stringify({
  productName, identifier: 'app.nfprogress.tracker.beta6',
  app: { windows: config.app.windows.map(w => ({ ...w, title: productName })), security: { csp } },
  bundle: { windows: { nsis: { installMode: 'currentUser' } } }
}))
JS
npm run tauri -- build --target "$TARGET" --bundles "$BUNDLE" --config "$config"
if [[ "$BUNDLE" != dmg ]]; then exit 0; fi

root="src-tauri/target/$TARGET/release/bundle"
hdiutil verify "$root"/dmg/*.dmg
arch=x86_64
if [[ "$TARGET" == aarch64-* ]]; then arch=arm64; fi
mountpoint=$(mktemp -d)
hdiutil attach -nobrowse -readonly -mountpoint "$mountpoint" "$root"/dmg/*.dmg
trap 'hdiutil detach "$mountpoint"; rmdir "$mountpoint"; rm -f "$config"; rmdir "$(dirname "$config")"' EXIT
lipo "$mountpoint"/*.app/Contents/MacOS/nfprogress-desktop -verify_arch "$arch"
test "$(plutil -extract CFBundleIdentifier raw "$mountpoint"/*.app/Contents/Info.plist)" = app.nfprogress.tracker.beta6
