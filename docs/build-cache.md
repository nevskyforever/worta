# Local build caches

Run `python3 scripts/maintenance/build_cache.py report` in the checkout you
are working on. Use the runner for local Cargo checks on macOS and Linux.
It detects the host architecture and preserves the command's working directory.

```bash
python3 scripts/maintenance/build_cache.py run -- cargo test --locked --manifest-path frontend/src-tauri/Cargo.toml
```

For cross-compilation, pass the target triple to both the runner and Cargo.
`Run Tauri.sh` and the private Desktop smoke client use the runner automatically
unless you override `CARGO_TARGET_DIR`. Direct Cargo and npm Tauri commands bypass
the runner and can leave several GiB in each checkout. Never point them into a
managed cache outside the runner's lock.

## Storage and limits

The default root is `~/Library/Caches/worta/build` on macOS and
`~/.cache/worta/build` on Linux. On this Mac the local Git setting
`worta.cargoCacheVolume` selects the trusted Files volume by UUID across linked
worktrees. Only development and test Cargo targets and locks go to its
`worta-build-cache` directory. The directory must already exist on the mounted,
writable volume. The runner falls back to local storage if the drive is absent.
Keep the drive connected until the command exits. Use only a trusted disk
because the cache contains executable code. Remove the preference with
`git config --local --unset worta.cargoCacheVolume`.
An explicit absolute `WORTA_BUILD_CACHE_DIR` overrides both Cargo and npm roots.

The Cargo registry and npm download cache already share downloads. Cargo targets
are keyed by architecture, `NFPROGRESS_BUILD_PROFILE` and a hash of the canonical
checkout path. An earlier test reproduced the wrong executable when two source
trees shared one writable target. The runner locks each target, disables
incremental compilation and defaults development and test debug symbols to zero.

Before and after commands the runner removes oversized targets and evicts
the least recently used idle targets first. The default limits are 2 GiB per
target (`NFPROGRESS_TAURI_TARGET_MAX_MB`) and 4 GiB across idle targets in
each root (`WORTA_CARGO_CACHE_MAX_MB`). Active builds can temporarily exceed
the budget. Protected artifacts and unmarked directories are retained.
Check free space on the checkout and cache volumes before starting large jobs.

Use `python3 scripts/maintenance/build_cache.py clean --days 7` to preview old
entries in the selected root. Use `clean-current` to preview the current
checkout, profile and architecture. Add `--apply` after reviewing the plan.
`bash "Run Tauri.sh" --clean` selects the managed dev launch target only.
The worktree report in `python3 scripts/maintenance/clean_generated.py` shows
local Cargo and npm sizes across linked checkouts. Its `--apply` is limited to
reviewed generated outputs in the script's own checkout. Stop builds first.

## Release isolation

Release workspaces use separate targets because bundles are inputs to provenance
checks. By default `build-tauri-local.sh` now runs Cargo cleanup on exit, including
failed qualification or packaging. `NFPROGRESS_TAURI_KEEP_BUNDLE=1` preserves only
the bundle at its original path: it is moved aside during `cargo clean` and then
restored without copying the target. It no longer retains all intermediates.
Only explicit `NFPROGRESS_TAURI_KEEP_BUILD_CACHE=1` retains the entire target for
diagnostics after a successful build within the configured size limit. Cargo
incremental output is disabled. Qualification omits Rust debug symbols and
cleans the dev profile before packaging. A per-architecture workspace lock
refuses competing invocations.

On success, failure, or a handled interrupt, the release build removes its
private dependency copy, frontend output and temporary directory, including
test databases. Release compilation stays in the worktree.

## npm dependencies

The macOS release scripts, local launchers and frontend acceptance checks
reuse an installation in `tauri-npm/install`. For a new checkout run

```bash
python3 scripts/maintenance/tauri_npm_cache.py --if-missing frontend
```

The helper checks the manifests and Node/npm versions under a lock and
stages each private copy before renaming it into place. Keep the seed and
checkout on the same APFS volume so that unchanged files share disk blocks.
Other filesystems may require a full copy. `--if-missing` leaves existing
installs intact. After changing dependencies, refresh the install deliberately
when no process is using it. Never link writable dependency trees together.
The original release cleanup incident is documented in
[the November audit](build-disk-audit-2026-11-04.md).
