#!/usr/bin/env python3
"""Read-only preflight and growth checks for worta deployments."""
from __future__ import annotations

import argparse
import json
import os
import stat
import sys
from pathlib import Path

MIB = 1024 ** 2
RESERVE = 2048 * MIB


def snapshot(path: Path) -> dict[str, int]:
    fs = os.statvfs(path)
    if fs.f_files <= 0 or fs.f_frsize <= 0:
        raise ValueError('filesystem capacity unavailable')
    return {
        'device': os.stat(path).st_dev,
        'fsid': fs.f_fsid,
        'available': fs.f_bavail * fs.f_frsize,
        'free_inodes': fs.f_favail,
        'total_inodes': fs.f_files,
    }


def hosting_usage(path: Path, device: int) -> dict[str, int]:
    """Measure only the release host's worta tree, including private upload directories."""
    root = path.lstat()
    if not stat.S_ISDIR(root.st_mode) or root.st_dev != device:
        raise ValueError('invalid hosting directory')
    seen = {root.st_ino}
    blocks = root.st_blocks

    def visit(directory: Path) -> None:
        nonlocal blocks
        with os.scandir(directory) as entries:
            for entry in entries:
                info = entry.stat(follow_symlinks=False)
                if info.st_dev != device:
                    raise ValueError('hosting directory crosses filesystems')
                if info.st_ino in seen:
                    continue
                seen.add(info.st_ino)
                blocks += info.st_blocks
                if stat.S_ISDIR(info.st_mode):
                    visit(Path(entry.path))

    visit(path)
    return dict(hosting_root=root.st_ino, hosting_bytes=blocks * 512, hosting_inodes=len(seen))


def check_space(now: dict[str, int], peak_bytes: int, peak_inodes: int) -> None:
    if now['available'] - peak_bytes < RESERVE:
        raise ValueError('less than 2 GiB available after projected peak')
    if 10 * (now['free_inodes'] - peak_inodes) < now['total_inodes']:
        raise ValueError('less than 10% of inodes available after projected peak')


def preflight(now: dict[str, int], peak_mib: int, peak_inodes: int,
              growth_mib: int, growth_inodes: int) -> dict[str, int]:
    if not (0 <= growth_mib <= peak_mib and 0 <= growth_inodes <= peak_inodes
            and peak_mib > 0 and peak_inodes > 0):
        raise ValueError('positive peak required; growth budgets must be between zero and peak')
    check_space(now, peak_mib * MIB, peak_inodes)
    return dict(now, growth_bytes=growth_mib * MIB, growth_inodes=growth_inodes)


def postflight(now: dict[str, int], before: dict[str, int]) -> dict[str, int]:
    if (not isinstance(before, dict) or set(before) != set(now) | {'growth_bytes', 'growth_inodes'}
            or any(type(value) is not int or value < 0 for value in before.values())):
        raise ValueError('invalid preflight record')
    if any(now[key] != before[key] for key in ('device', 'fsid', 'total_inodes')):
        raise ValueError('filesystem changed since preflight')
    used = before['available'] - now['available']
    inodes = before['free_inodes'] - now['free_inodes']
    check_space(now, 0, 0)
    # A shared filesystem includes other tenants. Always enforce the partition
    # reserves and report its deltas, but charge only our own deployment tree.
    extra = {}
    if 'hosting_root' in now:
        if now['hosting_root'] != before['hosting_root']:
            raise ValueError('hosting directory changed since preflight')
        extra = dict(filesystem_bytes_delta=used, filesystem_inodes_delta=inodes)
        used = now['hosting_bytes'] - before['hosting_bytes']
        inodes = now['hosting_inodes'] - before['hosting_inodes']
    if used > before['growth_bytes'] or inodes > before['growth_inodes']:
        raise ValueError(f'growth exceeds budget ({used} bytes, {inodes} inodes)')
    return dict(now, used_bytes_delta=used, used_inodes_delta=inodes, **extra)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--path', type=Path, default=Path('/'))
    parser.add_argument('--shared-hosting', action='store_true',
                        help='measure growth of the hosting directory while checking full disk reserves')
    modes = parser.add_subparsers(dest='mode', required=True)
    before = modes.add_parser('before')
    before.add_argument('--peak-mib', type=int, required=True)
    before.add_argument('--peak-inodes', type=int, required=True)
    before.add_argument('--growth-mib', type=int, required=True)
    before.add_argument('--growth-inodes', type=int, required=True)
    after = modes.add_parser('after')
    after.add_argument('--baseline', required=True, help='JSON from before on the same filesystem')
    args = parser.parse_args()
    try:
        now = snapshot(args.path)
        if args.shared_hosting:
            if args.path.resolve() == Path('/'):
                raise ValueError('specify the worta hosting directory')
            now.update(hosting_usage(args.path, now['device']))
        if args.mode == 'before':
            result = preflight(now, args.peak_mib, args.peak_inodes, args.growth_mib, args.growth_inodes)
        else:
            result = postflight(now, json.loads(args.baseline))
    except (OSError, ValueError) as error:
        print(f'VPS disk check failed: {error}', file=sys.stderr)
        return 1
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == '__main__':
    sys.exit(main())
