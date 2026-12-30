#!/usr/bin/env bash
# Local macOS build and manual 6.0 workflow. Never update stable manifests.
set -euo pipefail
cd "$(dirname "$0")/.."
node scripts/sync-tauri-versions.mjs --check-beta
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
root=/home/n/nevskyfore/worta
intel="worta-6.0.0-beta.9-macos-intel.zip"
arm="worta-6.0.0-beta.9-macos-arm64.zip"
source_dir="$root/.mac-$GITHUB_SHA"
if [[ "$1" == mac ]]; then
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
if [[ "$1" != mac ]]; then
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
  # remote() starts in the worta hosting root, covering both private and public uploads.
  remote "python3 - --path . --shared-hosting $1" < scripts/maintenance/vps_disk_guard.py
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
verify_mac() {
  remote "cd '$source_dir' && test \"\$(wc -l < SHA256SUMS)\" -eq 2 && grep -Fq '  $arm' SHA256SUMS && grep -Fq '  $intel' SHA256SUMS && sha256sum -c SHA256SUMS"
}
case "$1" in
  mac)
    for file in "$arm" "$intel"; do
      target=aarch64-apple-darwin
      if [[ "$file" == "$intel" ]]; then target=x86_64-apple-darwin; fi
      path="frontend/src-tauri/target/$target/release/bundle/$file"
      python3 scripts/verify-tauri-artifact.py "$path" "$GITHUB_SHA"
      echo "$(shasum -a 256 "$path" | cut -d' ' -f1)  $file $path" >> "$tmp/mac"
    done
    start_write
    while read -r hash file path; do
      upload_file </dev/null
    done < "$tmp/mac"
    remote "cd '$source_dir' && cat > SHA256SUMS && sha256sum -c SHA256SUMS" < <(cut -d' ' -f1-3 "$tmp/mac")
    verify_mac
    ;;
  before)
    verify_mac
    ;;
  upload)
    [[ "$PLATFORM" == windows-x64 ]]
    [[ "$(cat frontend/beta-output/SOURCE)" == "$GITHUB_SHA" ]]
    (cd frontend/beta-output && sha256sum -c SHA256SUMS)
    start_write
    for file in worta-6.0.0-beta.9-windows-x64.exe{,.sig}; do
      path="frontend/beta-output/$file"
      hash=$(sha256sum "$path" | cut -d' ' -f1)
      upload_file
    done
    ;;
  finish)
    start_write
    if [[ "$BUILD_RESULT" != success ]]; then
      host cleanup
      exit 1
    fi
    verify_mac
    remote "cd '$source_dir' && cp '$arm' '$intel' '$SSH_UPLOAD_DIR/' && cd '$SSH_UPLOAD_DIR' && sha256sum -c '$source_dir/SHA256SUMS'"
    host prepare > "$tmp/checksums"
    cat "$tmp/checksums"
    [[ $(wc -l < "$tmp/checksums") -eq 4 ]]
    while read -r hash file; do
      [[ "$hash" =~ ^[a-f0-9]{64}$ && "$file" =~ ^worta-[a-zA-Z0-9.-]+$ ]]
      curl --fail --silent --show-error --retry 2 --max-time 240 \
        "https://worta.ru/app/beta/$release/$file" -o "$tmp/$file"
      echo "$hash  $tmp/$file" | sha256sum -c -
    done < "$tmp/checksums"
    host activate
    for manifest in update_manifest.json latest.json; do
      if ! curl -fsS --retry 2 --max-time 45 "https://worta.ru/app/beta/$manifest?beta=$release" -o "$tmp/$manifest" ||
         ! grep -Fq "/app/beta/$release/" "$tmp/$manifest"; then
        host rollback
        exit 1
      fi
    done
    if ! curl -fsS --retry 2 --max-time 45 "https://worta.ru/?beta=$release" -o "$tmp/home" ||
       [[ $(grep -cF "/app/beta/$release/" "$tmp/home") -ne 3 ]]; then
      host rollback
      exit 1
    fi
    remote "python3 - public_html/app --beta --keep 3 --active-beta $release --apply" < scripts/maintenance/release_retention.py
    echo 'https://worta.ru/#beta-downloads' >> "$GITHUB_STEP_SUMMARY"
    ;;
  *) exit 2 ;;
esac
