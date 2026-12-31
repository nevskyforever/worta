#!/bin/bash
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")"
export PATH="${PATH:-/usr/bin:/bin}:$HOME/.cargo/bin:/opt/homebrew/bin:/Library/Frameworks/Python.framework/Versions/3.13/bin:/usr/local/bin"
if command -v python3.13 >/dev/null 2>&1; then
  exec python3.13 -m scripts.maintenance.desktop_preview
fi
exec python3 -m scripts.maintenance.desktop_preview
