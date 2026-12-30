import hashlib
import io
from pathlib import Path
import tarfile

import pytest

from scripts.maintenance.web_retention import retain


def manifest(files):
    return ''.join(f'{hashlib.sha256(data).hexdigest()}  {name}\n' for name, data in files.items()).encode()


def packages(root: Path):
    dist = root / 'frontend/dist'
    (dist / 'assets').mkdir(parents=True)
    (dist / 'assets/open-tab.js').write_bytes(b'older tab')
    releases = []
    for index in range(4):
        directory = root / f'web-{index}'
        directory.mkdir()
        files = {'index.html': str(index).encode(), 'assets/lazy.js': b'lazy', 'licenses/NOTICE': b'license'}
        with tarfile.open(directory / 'web.tar.gz', 'w:gz') as archive:
            for name, data in files.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
                if not index:
                    (dist / name).parent.mkdir(exist_ok=True)
                    (dist / name).write_bytes(data)
        bundle = {'revision': f'{index:040x}'.encode(), 'web.tar.gz': (directory / 'web.tar.gz').read_bytes(),
                  'SHA256SUMS': manifest(files)}
        for name, data in bundle.items():
            (directory / name).write_bytes(data)
        (directory / 'bundle.sha256').write_bytes(manifest(bundle))
        releases.append(directory)
    return dist, releases


def test_three_verified_packages_and_open_tab_assets_survive(tmp_path):
    dist, releases = packages(tmp_path.resolve())
    retain(dist, releases)
    assert all(p.is_dir() for p in releases)
    retain(dist, releases, apply=True)
    assert all(p.is_dir() for p in releases[:3])
    assert not releases[3].exists()
    assert (dist / 'assets/open-tab.js').read_bytes() == b'older tab'
    retain(dist, releases[:3], apply=True)


@pytest.mark.parametrize('bad', ['lazy', 'mixed', 'archive', 'order', 'link'])
def test_stop_before_any_unlink(tmp_path, bad):
    dist, releases = packages(tmp_path.resolve())
    if bad == 'lazy':
        (dist / 'assets/lazy.js').unlink()
    if bad == 'mixed':
        (releases[3] / 'database.dump').write_bytes(b'protected')
    if bad == 'archive':
        (releases[2] / 'web.tar.gz').write_bytes(b'broken')
    if bad == 'order':
        releases.reverse()
    if bad == 'link':
        (releases[3] / 'RESTORE.txt').symlink_to(dist / 'index.html')
    with pytest.raises((ValueError, FileNotFoundError)):
        retain(dist, releases, apply=True)
    assert all((p / 'web.tar.gz').exists() for p in releases)
