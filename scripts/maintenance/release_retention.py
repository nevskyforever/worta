"""Plan before unlinking, independently of upload times and unrelated files."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
from urllib.parse import urlsplit


BINARIES = {
    'arm': r'nfprogress-mac-arm-(\d+\.\d+\.\d+)\.zip',
    'intel': r'nfprogress-mac-intel-(\d+\.\d+\.\d+)\.zip',
    'windows': r'nfprogress-windows-x86_64-(\d+\.\d+\.\d+)-setup\.exe',
}
BETA = re.compile(r'worta-(\d+\.\d+\.\d+-beta\.\d+(?:\.\d+)?)-(macos-arm64\.zip|macos-intel\.zip|windows-x64\.exe(?:\.sig)?)')


def digest(path: Path) -> str:
    if path.is_symlink() or not path.is_file() or not path.stat().st_size:
        raise ValueError(f'Unsafe or empty release file: {path.name}')
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def references(root: Path) -> set[str]:
    """Protect links from all generations. Include the homepage for beta downloads."""
    protected = set()
    for path in [*root.glob('*.json'), root.parent / 'releases.json',
                 root.parent / 'index.html', *sorted((root / 'beta').glob('*.json'))]:
        if not path.exists() and not path.is_symlink():
            continue
        if path.is_symlink() or not path.is_file():
            raise ValueError('Unsafe release manifest')
        content = path.read_text(encoding='utf-8')
        if path.suffix == '.json':
            content = json.dumps(json.loads(content), ensure_ascii=False)
        for link in re.findall(r'(?:https?://[^/\s"]+)?/app/[^\s"<>\x27]+', content):
            protected.add(urlsplit(link).path.removeprefix('/app/'))
    return protected


def version(text: str) -> tuple[int, ...]:
    return tuple(map(int, text.replace('-beta.', '.').split('.')))


def plan(root: Path, keep: int, published: str | None = None) -> list[Path]:
    if root.is_symlink() or not root.is_dir() or (root / 'beta').is_symlink() or keep < 1:
        raise ValueError('Invalid release directory or retention count')
    protected = references(root)
    remove = []
    for pattern in BINARIES.values():
        versions = {}
        for file in root.iterdir():
            match = re.fullmatch(pattern, file.name)
            if not match:
                continue
            key = version(match[1])
            if key in versions or file.is_symlink() or not file.is_file() or not file.stat().st_size:
                raise ValueError('Ambiguous or unsafe release')
            versions[key] = file
        if published:
            latest = versions.get(version(published))
            if not latest or latest.name not in protected or max(versions) != version(published):
                raise ValueError('Expected release is not the latest published build')
        for key in sorted(versions, reverse=True)[keep:]:
            path = versions[key]
            signature = path.with_name(path.name + '.sig')
            if path.name in protected or signature.name in protected:
                continue
            if signature.is_symlink():
                raise ValueError('Unsafe signature')
            if signature.exists():
                remove.append(signature)
            remove.append(path)
    return remove


def beta_plan(root: Path, keep: int, active: str | None = None) -> list[Path]:
    """Only retire complete, recognised beta sets. Never touch the stable bridge."""
    beta = root / 'beta'
    if root.is_symlink() or beta.is_symlink() or keep < 1:
        raise ValueError('Invalid beta channel')
    protected = references(root)
    groups = []
    for d in beta.iterdir():
        if not re.fullmatch(r'[a-f0-9]{40}-\d+-\d+', d.name):
            continue
        if d.is_symlink() or not d.is_dir():
            raise ValueError('Unsafe beta directory')
        files = sorted(d.iterdir())
        names = [BETA.fullmatch(p.name) for p in files]
        if (len(files) != 4 or not all(names) or len({m[1] for m in names}) != 1
                or any(p.is_symlink() or not p.is_file() or not p.stat().st_size for p in files)):
            raise ValueError('Unexpected beta set')
        # Repeated builds of the same version are ordered by run, never by commit hash.
        _, run, attempt = d.name.split('-')
        groups.append(((version(names[0][1]), int(run), int(attempt)), d.name, files))
    groups.sort(reverse=True)
    if active and (not groups or groups[0][1] != active or not all(
            p.relative_to(root).as_posix() in protected for p in groups[0][2] if p.suffix != '.sig')):
        raise ValueError('Expected beta is not the latest published build')
    return [p for _, name, files in groups[keep:]
            if not any(item.startswith('beta/' + name + '/') for item in protected) for p in files]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root', type=Path)
    parser.add_argument('--keep', type=int, default=3)
    parser.add_argument('--published')
    parser.add_argument('--beta', action='store_true')
    parser.add_argument('--active-beta')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--expect-plan')
    args = parser.parse_args()
    root = args.root
    def select():
        return beta_plan(root, args.keep, args.active_beta) if args.beta else plan(root, args.keep, args.published)
    files = select()
    checksums = {str(f.relative_to(root)): digest(f) for f in files}
    fingerprint = hashlib.sha256(json.dumps(checksums, sort_keys=True).encode()).hexdigest()
    print(json.dumps(dict(plan=fingerprint, bytes=sum(f.stat().st_size for f in files),
                          sha256=checksums), sort_keys=True), flush=True)
    if not args.apply:
        return
    if args.expect_plan and args.expect_plan != fingerprint:
        raise ValueError('Cleanup plan changed')
    if select() != files:
        raise ValueError('Release inventory changed')
    for f in files:
        if digest(f) != checksums[str(f.relative_to(root))]:
            raise ValueError('Release changed during cleanup')
        f.unlink()
    if args.beta:
        for directory in {p.parent for p in files}:
            directory.rmdir()


if __name__ == '__main__':
    main()
