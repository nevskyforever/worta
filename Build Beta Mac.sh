#!/bin/bash
# Prepare the local macOS prerequisites for the manual 6.0 workflow.
set -euo pipefail
cd "$(dirname "$0")"
node scripts/sync-tauri-versions.mjs --check-beta
GITHUB_SHA=$(git rev-parse HEAD)
export GITHUB_SHA
check_source() {
  test -z "$(git status --porcelain)"
  test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
  test "$(git ls-remote origin refs/heads/6.0 | cut -f1)" = "$GITHUB_SHA"
}
check_source
export CI=true CARGO_INCREMENTAL=0 NFPROGRESS_BUILD_PROFILE=beta
export BUNDLE=dmg VITE_DESKTOP_BETA=1 VITE_DESKTOP_CLOUD=1 VITE_API_BASE_URL=https://app.worta.ru
# Both targets consume the same frontend. Never run two writers against dist.
(cd frontend && npm run build)
build_mac() (
  export TARGET="$1"
  cargo test --manifest-path frontend/src-tauri/Cargo.toml --release --locked --target "$TARGET" --lib sync
  bash scripts/build-desktop-beta.sh
)
build_mac aarch64-apple-darwin &
arm_pid=$!
build_mac x86_64-apple-darwin &
intel_pid=$!
status=0
wait "$arm_pid" || status=1
wait "$intel_pid" || status=1
((status == 0))
check_source
bash scripts/desktop-beta-host.sh mac
