"""Retire complete Web rollback packages after a verified release, keeping three.

The deployment supplies its ordered history (newest first). Never deduce which
hashed assets are unused from timestamps, nor mutate the live dist directory.
"""
from __future__ import annotations

import argparse
import hashlib
from pathlib import Path, PurePosixPath
import re
import tarfile


def checksums(path: Path) -> dict[str, str]:
    result = {}
    for line in path.read_text().splitlines():
        sha, name = line.split('  ', 1)
        if (not re.fullmatch('[a-f0-9]{64}', sha) or not name or name in result
                or name.startswith('/') or '..' in PurePosixPath(name).parts
                or str(PurePosixPath(name)) != name):
            raise ValueError(f'Unsafe manifest in {path.parent.name}')
        result[name] = sha
    if not result:
        raise ValueError('Empty manifest')
    return result


def verify_files(root: Path, manifest: dict[str, str]) -> None:
    for name, sha in manifest.items():
        path = root / name
        if not path.is_file() or path.resolve(strict=True) != path:
            raise ValueError(f'Not a regular release file: {name}')
        with path.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != sha:
                raise ValueError(f'Checksum failed: {name}')


def verify_package(directory: Path) -> tuple[str, dict[str, str]]:
    if directory.resolve(strict=True) != directory or not directory.is_dir():
        raise ValueError('Unsafe release directory')
    bundle = checksums(directory / 'bundle.sha256')
    if not {'web.tar.gz', 'revision', 'SHA256SUMS'} <= bundle.keys():
        raise ValueError('Incomplete Web package')
    verify_files(directory, bundle)
    revision = (directory / 'revision').read_text().strip()
    if not re.fullmatch('[0-9a-f]{40}', revision):
        raise ValueError('Missing revision')
    files = checksums(directory / 'SHA256SUMS')
    if 'index.html' not in files or not any(name.startswith('assets/') for name in files):
        raise ValueError('Incomplete distribution')
    remaining = dict(files)
    with tarfile.open(directory / 'web.tar.gz', 'r:gz') as archive:
        for member in archive:
            if member.isdir():
                continue
            if not member.isfile() or member.name not in remaining:
                raise ValueError('Unlisted member or link')
            with archive.extractfile(member) as content:
                if hashlib.file_digest(content, 'sha256').hexdigest() != remaining.pop(member.name):
                    raise ValueError('Archive differs from manifest')
    if remaining:
        raise ValueError('Missing archived files')
    return revision, files


def retain(dist: Path, releases: list[Path], apply: bool = False) -> None:
    if not releases or len(set(releases)) != len(releases):
        raise ValueError('Expected distinct releases, newest first')
    if dist.resolve(strict=True) != dist or any(p.parent != dist.parent.parent for p in releases):
        raise ValueError('Unexpected deployment layout')
    packages = [verify_package(p) for p in releases]
    if len(set(rev for rev, _ in packages)) != len(packages):
        raise ValueError('Duplicated revision')
    verify_files(dist, packages[0][1])
    for directory, (rev, _) in zip(releases, packages):
        action = 'keep' if directory in releases[:3] else 'retire'
        print(action, rev, directory.name, flush=True)
        if action == 'keep':
            continue
        # Backend/config/database rollback packages are never Web-only.
        allowed = {'web.tar.gz', 'revision', 'SHA256SUMS', 'bundle.sha256', 'inventory.sha256',
                   'ops.sha256', 'RESTORE.txt', 'publish-web.py'}
        if (not re.fullmatch('web-[a-zA-Z0-9-]+', directory.name)
                or any(f.name not in allowed or f.is_symlink() or not f.is_file() for f in directory.iterdir())):
            raise ValueError('Mixed or unknown release package. Preserve it for review.')
    if apply:
        for directory in releases[3:]:
            verify_files(dist, packages[0][1])
            for file in ('web.tar.gz', 'SHA256SUMS', 'revision', 'bundle.sha256',
                         'inventory.sha256', 'ops.sha256', 'RESTORE.txt', 'publish-web.py'):
                (directory / file).unlink(missing_ok=True)
            directory.rmdir()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('dist', type=Path)
    parser.add_argument('releases', nargs='+', type=Path)
    args = parser.parse_args()
    retain(args.dist, args.releases, args.apply)
