import json

import pytest

from scripts.promote_beta_6011 import BASE, NAMES, VERSION, digest, promote


def test_beta_promotion(tmp_path):
    app = tmp_path / 'public_html/app'
    beta = app / 'beta'
    beta.mkdir(parents=True)
    windows = dict(version=VERSION, notes='Обновление 6.0\n\nТест')
    mac = windows.copy()
    for platform, name in NAMES.items():
        path = app / name
        path.write_bytes(platform.encode())
        if platform.startswith('mac'):
            mac[platform] = dict(version=VERSION, size=path.stat().st_size, sha256=digest(path), url=BASE + name)
        else:
            windows['platforms'] = {platform: dict(signature='test', url=BASE + name)}
            (app / (name + '.sig')).write_text('test')
    files = ['update_manifest.json', 'latest.json']
    for name, manifest in zip(files, (mac, windows)):
        (app / name).write_text(json.dumps(manifest))
        (beta / name).write_text('{"version":"6.0.9"}')
    hashes = [digest(app / name) for name in [*NAMES.values(), *files]]
    with pytest.raises(ValueError):
        promote(tmp_path, ['bad', *hashes[1:]])
    assert not (beta / VERSION).exists()
    promote(tmp_path, hashes)
    promote(tmp_path, hashes)
    for name in NAMES.values():
        assert digest(beta / VERSION / name) == digest(app / name)
    for name in files:
        assert json.loads((beta / name).read_bytes())['version'] == VERSION
        assert BASE + 'beta/' + VERSION + '/' in (beta / name).read_text()
    assert json.loads((beta / 'latest.json').read_bytes())['platforms']['windows-x86_64']['signature'] == 'test'
    assert not (app.parent / 'index.html').exists()
