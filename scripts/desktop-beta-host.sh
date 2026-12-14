#!/usr/bin/env bash
# Local Intel build and manual 6.0 workflow. Never update stable manifests.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
root=/home/n/nevskyfore/worta
intel="worta-6.0.0-beta.1-macos-intel.dmg"
source_dir="$root/.intel-$GITHUB_SHA"
if [[ "$1" == intel ]]; then
  export SSH_UPLOAD_DIR="$source_dir"
  export SSH_UPLOAD_KEY_PATH="${SSH_UPLOAD_KEY_PATH:-$HOME/.ssh/worta_hosting}"
else
  [[ "$GITHUB_REF" == refs/heads/6.0 ]]
  [[ "$GITHUB_RUN_ID" =~ ^[0-9]+$ && "$GITHUB_RUN_ATTEMPT" =~ ^[0-9]+$ ]]
  release="$GITHUB_SHA-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
  export SSH_UPLOAD_DIR="$root/.beta-$release"
fi
umask 077
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [[ "$1" != intel ]]; then
  export SSH_UPLOAD_KEY_PATH="$tmp/hosting"
  printf '%s\n' "${SSH_UPLOAD_PRIVATE_KEY:?}" > "$SSH_UPLOAD_KEY_PATH"
  unset SSH_UPLOAD_PRIVATE_KEY
  mkdir -p "$HOME/.ssh"
  echo '77.222.62.219 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA93iOFfoJM9tNH4brPbiKrwDeaRmBV0odjkM1zc+t/q' >> "$HOME/.ssh/known_hosts"
fi
remote() {
  ssh -i "$SSH_UPLOAD_KEY_PATH" -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectionAttempts=3 -o ConnectTimeout=30 \
    nevskyfore@77.222.62.219 "cd $root && $1"
}
guard() {
  remote "python3 - --path . $1" < scripts/maintenance/vps_disk_guard.py
}
host() {
  remote "python3 - $release $1" < scripts/desktop_beta_site.py
}

# Bound each actual hosting operation, excluding the long CI build on shared hosting.
after() { guard "after --baseline '$baseline'"; }
start_write() {
    remote 'df -B1 . public_html/app; df -i . public_html/app; test "$(stat -c %d .)" = "$(stat -c %d public_html/app)"'
    baseline=$(guard 'before --peak-mib 1024 --peak-inodes 128 --growth-mib 896 --growth-inodes 64')
    echo "$baseline"
    trap 'result=$?; after || result=1; rm -rf "$tmp"; exit "$result"' EXIT
}
upload_file() {
  for delay in 0 5 15; do
    sleep "$delay"
    if bash scripts/upload-release.sh "$path" "$file.part" &&
       remote "cd '$SSH_UPLOAD_DIR' && echo '$hash  $file.part' | sha256sum -c - && mv '$file.part' '$file'"; then
      return 0
    fi
  done
  return 1
}
verify_intel() {
  remote "cd '$source_dir' && sha256sum -c SHA256SUMS"
}
case "$1" in
  intel)
    file="$intel"
    images=(frontend/src-tauri/target/x86_64-apple-darwin/release/bundle/dmg/"worta 6.0 beta 1_6.0.0_"*.dmg)
    [[ ${#images[@]} == 1 ]]
    path="${images[0]}"
    test -s "$path"
    hash=$(sha256sum "$path" | cut -d' ' -f1)
    start_write
    upload_file
    remote "cd '$source_dir' && echo '$hash  $file' > SHA256SUMS && sha256sum -c SHA256SUMS"
    ;;
  before)
    verify_intel
    ;;
  upload)
    case "$PLATFORM" in
      windows-x64) ext=exe ;;
      macos-arm64) ext=dmg ;;
      *) exit 2 ;;
    esac
    file="worta-6.0.0-beta.1-$PLATFORM.$ext"
    path="frontend/beta-output/$file"
    size=$(wc -c < "$path")
    ((size > 0 && size <= 256 * 1024 * 1024))
    read -r hash name < frontend/beta-output/SHA256SUMS
    [[ "$hash" =~ ^[a-f0-9]{64}$ && "$name" == "$file" ]]
    [[ "$(cat frontend/beta-output/SOURCE)" == "$GITHUB_SHA" ]]
    start_write
    upload_file
    ;;
  finish)
    start_write
    if [[ "$BUILD_RESULT" != success ]]; then
      host cleanup
      exit 1
    fi
    verify_intel
    remote "cd '$source_dir' && cp '$intel' '$SSH_UPLOAD_DIR/' && cd '$SSH_UPLOAD_DIR' && sha256sum -c '$source_dir/SHA256SUMS'"
    host prepare > "$tmp/checksums"
    cat "$tmp/checksums"
    [[ $(wc -l < "$tmp/checksums") -eq 3 ]]
    while read -r hash file; do
      [[ "$hash" =~ ^[a-f0-9]{64}$ && "$file" =~ ^worta-[a-zA-Z0-9.-]+$ ]]
      curl --fail --silent --show-error --retry 2 --max-time 240 \
        "https://worta.ru/app/beta/$release/$file" -o "$tmp/$file"
      echo "$hash  $tmp/$file" | sha256sum -c -
    done < "$tmp/checksums"
    host activate
    if ! curl -fsS --retry 2 --max-time 45 "https://worta.ru/?beta=$release" -o "$tmp/home" ||
       [[ $(grep -cF "/app/beta/$release/" "$tmp/home") -ne 3 ]]; then
      host rollback
      exit 1
    fi
    echo 'https://worta.ru/#beta-downloads' >> "$GITHUB_STEP_SUMMARY"
    ;;
  *) exit 2 ;;
esac
