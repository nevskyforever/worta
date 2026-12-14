#!/usr/bin/env python3
"""Read-only preflight and growth check for manual worta VPS deployments."""
from __future__ import annotations

import argparse
import json
import os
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
    if used > before['growth_bytes'] or inodes > before['growth_inodes']:
        raise ValueError(f'growth exceeds budget ({used} bytes, {inodes} inodes)')
    return dict(now, used_bytes_delta=used, used_inodes_delta=inodes)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--path', type=Path, default=Path('/'))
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
