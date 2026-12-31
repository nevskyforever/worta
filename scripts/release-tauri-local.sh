#!/bin/bash
# Build and qualify a local Tauri release. Legacy hosting publication is an
# explicit transition-only opt-in and is never part of the normal build.
set -euo pipefail

ARCH="${1:-}"
export NFPROGRESS_BUILD_PROFILE=production
SCRIPT_SOURCE="${BASH_SOURCE[0]:-$0}"
SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_SOURCE")" && pwd -P)"
ROOT_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"

case "$ARCH" in
  arm)
    BUILD_DIR="$ROOT_DIR/build-tauri-arm"
    ARTIFACT_PREFIX="nfprogress-tauri-mac-arm"
    ;;
  intel)
    BUILD_DIR="$ROOT_DIR/build-tauri-intel"
    ARTIFACT_PREFIX="nfprogress-tauri-mac-intel"
    ;;
  *)
    echo "Использование: $0 arm|intel"
    exit 2
    ;;
esac

VERSION="$(node "$ROOT_DIR/scripts/sync-tauri-versions.mjs" --version-only)"
ARTIFACT_PATH="$BUILD_DIR/$ARTIFACT_PREFIX-$VERSION.zip"
SOURCE_REVISION="$(git -C "$ROOT_DIR" rev-parse HEAD)"
TARGET="aarch64-apple-darwin"
if [ "$ARCH" = "intel" ]; then
  TARGET="x86_64-apple-darwin"
fi

if [ "${NFPROGRESS_TAURI_REUSE_ARTIFACT:-0}" = "1" ] && [ -f "$ARTIFACT_PATH" ]; then
  echo "Переиспользуется явно разрешённый Tauri-архив: $ARTIFACT_PATH"
else
  NFPROGRESS_TAURI_RUN_FRONTEND_CHECKS=1 \
  NFPROGRESS_TAURI_RUN_RUST_CHECKS=1 \
  NFPROGRESS_TAURI_KEEP_DMG=1 \
  NFPROGRESS_TAURI_KEEP_BUNDLE=1 \
    "$ROOT_DIR/scripts/build-tauri-local.sh" "$ARCH"
fi

python3 "$ROOT_DIR/scripts/verify-tauri-artifact.py" "$ARTIFACT_PATH" "$SOURCE_REVISION"

APP_PATH="$ROOT_DIR/.tauri-build-workspaces/$ARCH/frontend/src-tauri/target/$TARGET/release/bundle/macos/worta.app"
DMG_PATH="$BUILD_DIR/$ARTIFACT_PREFIX-$VERSION.dmg"
if [ ! -d "$APP_PATH" ] || [ ! -f "$DMG_PATH" ]; then
  echo "Release qualification requires the retained app and DMG: $APP_PATH; $DMG_PATH" >&2
  exit 1
fi
"$ROOT_DIR/scripts/verify-tauri-macos-app.sh" "$APP_PATH" "$TARGET"

if command -v shasum >/dev/null 2>&1; then
  sha256_file() { shasum -a 256 "$1" | awk '{print $1}'; }
else
  sha256_file() { sha256sum "$1" | awk '{print $1}'; }
fi

if python3 - "$ROOT_DIR/frontend/src-tauri/tauri.conf.json" <<'PY'
import json
import sys

config = json.load(open(sys.argv[1], encoding="utf-8"))
updater = config.get("plugins", {}).get("updater", {})
raise SystemExit(0 if updater.get("pubkey") and updater.get("endpoints") else 1)
PY
then
  UPDATER_STATUS="enabled"
else
  UPDATER_STATUS="disabled"
fi

WORKTREE_STATUS="clean"
if ! git -C "$ROOT_DIR" diff --quiet; then
  WORKTREE_STATUS="dirty (not included in commit SHA)"
fi

printf '\n=== Tauri macOS release qualification ===\n'
printf 'Версия: %s\n' "$VERSION"
printf 'Commit SHA: %s\n' "$SOURCE_REVISION"
printf 'Рабочее дерево: %s\n' "$WORKTREE_STATUS"
printf 'Архитектура: %s\n' "$TARGET"
printf 'App: %s (%s)\n' "$APP_PATH" "$(du -sh "$APP_PATH" | awk '{print $1}')"
printf 'DMG: %s (%s, SHA-256 %s)\n' "$DMG_PATH" "$(du -h "$DMG_PATH" | awk '{print $1}')" "$(sha256_file "$DMG_PATH")"
printf 'Release ZIP: %s (%s, SHA-256 %s)\n' "$ARTIFACT_PATH" "$(du -h "$ARTIFACT_PATH" | awk '{print $1}')" "$(sha256_file "$ARTIFACT_PATH")"
printf 'OS signing/notarization: unsigned (optional gate not requested)\n'
printf 'Tauri updater: %s\n' "$UPDATER_STATUS"
printf 'Qualification: PASS; publication: %s\n' "${NFPROGRESS_TAURI_RELEASE_UPLOAD:-0} (explicit legacy-transition opt-in only)"

echo "Локальный Tauri-архив готов: $ARTIFACT_PATH"

if [ "${NFPROGRESS_TAURI_RELEASE_UPLOAD:-0}" != "1" ]; then
  echo "Публикация отключена. Для legacy transition hosting задайте NFPROGRESS_TAURI_RELEASE_UPLOAD=1 явно."
  exit 0
fi

MANIFEST_LOCK_DIR="$ROOT_DIR/.release-tauri-manifest.lock"
MANIFEST_DIR=""

while ! mkdir "$MANIFEST_LOCK_DIR" 2>/dev/null; do
  lock_pid=""
  if [ -f "$MANIFEST_LOCK_DIR/pid" ] \
    && read -r lock_pid < "$MANIFEST_LOCK_DIR/pid" \
    && [[ "$lock_pid" =~ ^[0-9]+$ ]] \
    && ! kill -0 "$lock_pid" 2>/dev/null; then
    echo "Удаляется блокировка манифеста от завершившегося релиза (PID $lock_pid)."
    rm -f -- "$MANIFEST_LOCK_DIR/pid"
    rmdir "$MANIFEST_LOCK_DIR" 2>/dev/null || true
    continue
  fi
  echo "Ожидается обновление общего манифеста другим macOS-релизом..."
  sleep 1
done
printf '%s\n' "$$" > "$MANIFEST_LOCK_DIR/pid"

cleanup_release_manifest() {
  if [ -n "$MANIFEST_DIR" ]; then rm -rf -- "$MANIFEST_DIR"; fi
  rm -f -- "$MANIFEST_LOCK_DIR/pid"
  rmdir "$MANIFEST_LOCK_DIR" 2>/dev/null || true
}
trap cleanup_release_manifest EXIT
trap 'exit 130' HUP INT TERM

MANIFEST_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nfprogress-legacy-manifest.XXXXXX")"
MANIFEST_PATH="$MANIFEST_DIR/update_manifest.json"
WORTA_MANIFEST_PATH="$MANIFEST_DIR/update_manifest_worta.json"
REMOTE_RELEASES_PATH="$MANIFEST_DIR/releases-current.json"
RELEASES_PATH="$MANIFEST_DIR/releases.json"

# A partial publication must start from each site's current manifest. Never
# replace another platform with data from the other generation or a local copy.
fetch_manifest() {
  curl --fail --location --retry 3 --silent --show-error --proto '=https' --max-time 60 \
    --header 'Cache-Control: no-cache' --output "$2" "$1" || {
    echo "Не удалось получить $1. Публикация остановлена." >&2
    exit 1
  }
}
fetch_manifest "https://nfproject.ru/app/update_manifest.json" "$MANIFEST_PATH"
fetch_manifest "https://worta.ru/app/update_manifest.json" "$WORTA_MANIFEST_PATH"
fetch_manifest "https://worta.ru/releases.json" "$REMOTE_RELEASES_PATH"

python3 - "$MANIFEST_PATH" "$WORTA_MANIFEST_PATH" "$REMOTE_RELEASES_PATH" <<'PY'
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

platforms = {"windows", "macos-arm", "macos-intel"}
hosts = {"nfproject.ru", "www.nfproject.ru", "worta.ru", "www.worta.ru", "github.com"}

def unique_keys(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("повторяющийся ключ")
    return result

def invalid_number(_):
    raise ValueError("недопустимое число JSON")

def valid_version(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", value)

def valid_download(value):
    if not isinstance(value, str) or any(c.isspace() for c in value):
        return False
    url = urlsplit(value)
    return (url.scheme == "https" and url.netloc in hosts and "/beta/" not in url.path
            and url.path.lower().endswith((".zip", ".exe", ".dmg")))

def check_update(data):
    if not valid_version(data.get("version")) or not isinstance(data.get("notes"), str):
        raise ValueError("нет версии или описания")
    for platform in ("windows", "macos_arm", "macos_intel"):
        row = data.get(platform)
        if (not isinstance(row, dict) or not valid_version(row.get("version")) or not valid_download(row.get("url"))
                or type(row.get("size")) is not int or row["size"] <= 0
                or not isinstance(row.get("sha256"), str) or not re.fullmatch("[0-9a-fA-F]{64}", row["sha256"])):
            raise ValueError(f"неполные данные обновления для {platform}")
        for key in ("version", "url"):
            if data.get(f"{platform}_{key}", row[key]) != row[key]:
                raise ValueError(f"несогласованные данные для {platform}")

def check_catalog(data):
    rows = data.get("releases")
    if type(data.get("schema_version")) is not int or data["schema_version"] != 1 or not isinstance(rows, list):
        raise ValueError("неверный формат каталога")
    remaining = platforms.copy()
    for row in rows:
        if not isinstance(row, dict) or row.get("platform") not in remaining:
            raise ValueError("неизвестная или повторяющаяся платформа")
        remaining.remove(row["platform"])
        status, version, url = row.get("status"), row.get("version"), row.get("url")
        if status not in ("available", "preparing", "unavailable"):
            raise ValueError("неизвестный статус загрузки")
        if (status != "unavailable" or version is not None) and not valid_version(version):
            raise ValueError(f"неверная версия для {row['platform']}")
        if not (valid_download(url) if status == "available" else url is None):
            raise ValueError(f"неверная запись для {row['platform']}")
    if remaining:
        raise ValueError("неполный список платформ")

for path, check in zip(sys.argv[1:], (check_update, check_update, check_catalog)):
    try:
        data = json.loads(Path(path).read_text(encoding="utf-8"), object_pairs_hook=unique_keys,
                          parse_constant=invalid_number)
        if not isinstance(data, dict):
            raise ValueError("ожидался объект JSON")
        check(data)
    except (ValueError, TypeError) as error:
        raise SystemExit(f"Публикация остановлена. Ошибка в {Path(path).name}: {error}")
PY

if [[ "$VERSION" == "6.0.12" && "${RELEASE_NOTES:-}" != $'Обновление 6.0\n\n'?* ]]; then
  echo "Для сборки 6.0.12 требуется описание с заголовком «Обновление 6.0»." >&2
  exit 1
fi
export RELEASE_NOTES="${RELEASE_NOTES:-}"
for current_manifest in "$MANIFEST_PATH" "$WORTA_MANIFEST_PATH"; do
  RELEASE_BASE_URL="https://worta.ru/app" \
  RELEASE_MANIFEST_PATH="$current_manifest" \
    python3 "$ROOT_DIR/scripts/update-release-manifest.py" "$VERSION" "macos_${ARCH}" "$ARTIFACT_PATH"
  python3 - "$current_manifest" "macos_${ARCH}" <<'PY'
import json
import sys

manifest_path, platform = sys.argv[1:]
manifest = json.load(open(manifest_path, encoding="utf-8"))
release = manifest.get(platform, {})
if not isinstance(release, dict) or not release.get("sha256") or not release.get("size"):
    raise SystemExit(f"В манифесте нет sha256/size для {platform}.")
PY
done

(cd "$MANIFEST_DIR" && python3 "$ROOT_DIR/scripts/create-legacy-manifest.py")
python3 "$ROOT_DIR/scripts/create-worta-releases-manifest.py" \
  --version "$VERSION" \
  --source "$REMOTE_RELEASES_PATH" \
  --platform "macos-$ARCH" \
  --output "$RELEASES_PATH"

# Prepare all four files first. Both updater generations link to this archive.
export SSH_UPLOAD_DIR="/home/n/nevskyfore/worta/public_html/app"
"$ROOT_DIR/scripts/upload-release.sh" "$ARTIFACT_PATH" "nfprogress-mac-${ARCH}-${VERSION}.zip"

# Both stable architectures share the same diagnostics version. The second
# publication verifies it again before any updater points at the new archive.
if [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  python3 "$ROOT_DIR/scripts/maintenance/register_diagnostics_release.py" \
    --revision "$SOURCE_REVISION" --version "$VERSION"
fi

"$ROOT_DIR/scripts/upload-release.sh" "$WORTA_MANIFEST_PATH" "update_manifest.json"

export SSH_UPLOAD_DIR="/home/n/nevskyfore/nfproject/public_html/app"
"$ROOT_DIR/scripts/upload-release.sh" "$MANIFEST_PATH" "update_manifest.json"
"$ROOT_DIR/scripts/upload-release.sh" "$MANIFEST_DIR/update_manifest_legacy.json" "update_manifest_legacy.json"

export SSH_UPLOAD_DIR="/home/n/nevskyfore/worta/public_html"
"$ROOT_DIR/scripts/upload-release.sh" "$RELEASES_PATH" "releases.json"
