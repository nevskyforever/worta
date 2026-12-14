#!/bin/bash
# Prepare the local Intel prerequisite for the manual 6.0 workflow.
set -euo pipefail
cd "$(dirname "$0")"
GITHUB_SHA=$(git rev-parse HEAD)
export GITHUB_SHA
check_source() {
  test -z "$(git status --porcelain)"
  test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
  test "$(git ls-remote origin refs/heads/6.0 | cut -f1)" = "$GITHUB_SHA"
}
check_source
export CI=true CARGO_INCREMENTAL=0 NFPROGRESS_BUILD_PROFILE=beta
export TARGET=x86_64-apple-darwin BUNDLE=dmg VITE_DESKTOP_CLOUD=1 VITE_API_BASE_URL=https://app.worta.ru
cargo test --manifest-path frontend/src-tauri/Cargo.toml --release --locked --target "$TARGET" --lib sync
bash scripts/build-desktop-beta.sh
check_source
bash scripts/desktop-beta-host.sh intel
