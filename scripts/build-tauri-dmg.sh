#!/bin/bash
# Build a plain distributable DMG without Finder/AppleScript layout automation.
set -euo pipefail

SCRIPT_SOURCE="${BASH_SOURCE[0]:-$0}"
SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_SOURCE")" && pwd -P)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
TARGET="${1:-}"
FRONTEND_DIR="${NFPROGRESS_TAURI_FRONTEND_DIR:-$ROOT_DIR/frontend}"

if [ "$(uname -s)" != "Darwin" ]; then
  echo "This script creates a macOS DMG and must run on macOS."
  exit 2
fi

case "$TARGET" in
  aarch64-apple-darwin|x86_64-apple-darwin) ;;
  *)
    echo "Usage: $0 aarch64-apple-darwin|x86_64-apple-darwin [output.dmg]"
    exit 2
    ;;
esac

FRONTEND_DIR="$(cd -- "$FRONTEND_DIR" && pwd -P)"
BUILD_TARGET_DIR="$FRONTEND_DIR/src-tauri/target"
APP_NAME=worta
build_args=(--bundles app)
if [[ "${NFPROGRESS_BUILD_PROFILE:-}" == beta ]]; then
  APP_NAME="worta Beta"
  build_args+=(--config "${BETA_CONFIG:?}")
else
  node "$ROOT_DIR/scripts/sync-tauri-versions.mjs" --frontend-dir "$FRONTEND_DIR"
fi
VERSION="$(node "$ROOT_DIR/scripts/sync-tauri-versions.mjs" --version-only)"
if [[ "$VERSION" == 6.* && "${NFPROGRESS_BUILD_PROFILE:-production}" == production ]]; then
  # Vite requests and the native session vault must use the same cloud origin.
  export VITE_API_BASE_URL=https://app.worta.ru VITE_DESKTOP_CLOUD=1 VITE_DESKTOP_BETA=0
  export VITE_WORTA_ERROR_REPORTS=1 WORTA_LEGAL_SET_SHA256=19708e41012ab2000714ed2c5bddcf3002799ebd56f9275c4ff23b792c2c2f2f
fi
OUTPUT_PATH="${2:-$BUILD_TARGET_DIR/$TARGET/release/bundle/dmg/nfprogress-$VERSION-$TARGET.dmg}"
case "$OUTPUT_PATH" in
  /*) ;;
  *) OUTPUT_PATH="$FRONTEND_DIR/$OUTPUT_PATH" ;;
esac

STAGING_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nfprogress-tauri-dmg.XXXXXX")"
trap 'rm -rf -- "$STAGING_DIR"' EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
if [ -z "${NFPROGRESS_TAURI_FRONTEND_DIR:-}" ]; then
  # The standalone command keeps only the verified DMG at its usual path.
  BUILD_TARGET_DIR="$STAGING_DIR/target"
fi
APP_PATH="$BUILD_TARGET_DIR/$TARGET/release/bundle/macos/$APP_NAME.app"

cd "$FRONTEND_DIR"
CARGO_INCREMENTAL=0 CARGO_TARGET_DIR="$BUILD_TARGET_DIR" \
  npx tauri build --target "$TARGET" "${build_args[@]}"

if [ ! -d "$APP_PATH" ]; then
  echo "Tauri did not produce the expected app bundle: $APP_PATH"
  exit 1
fi

"$ROOT_DIR/scripts/verify-tauri-macos-app.sh" "$APP_PATH" "$TARGET"

mkdir -p "$(dirname "$OUTPUT_PATH")"
mkdir "$STAGING_DIR/image"
ditto "$APP_PATH" "$STAGING_DIR/image/$APP_NAME.app"
ln -s /Applications "$STAGING_DIR/image/Applications"
hdiutil create -volname "$APP_NAME" -srcfolder "$STAGING_DIR/image" -ov -format UDZO "$STAGING_DIR/worta.dmg"
hdiutil verify "$STAGING_DIR/worta.dmg"
mv -f -- "$STAGING_DIR/worta.dmg" "$OUTPUT_PATH"

echo "$OUTPUT_PATH"
