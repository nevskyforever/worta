import json
import hashlib
from pathlib import Path

import pytest

from scripts.desktop_beta_site import HEADING, INSTALLERS, PREFIX, PREVIOUS_HEADING, publish

RELEASE = 'a' * 40 + '-120-1'
PAGE = f'''<div>stable</div><div>{PREVIOUS_HEADING}<p>pending</p></div>
<div class="download-grid" role="group" aria-labelledby="beta-downloads">
<button>Скачать для Windows</button><button>Скачать для Mac</button><button>Скачать для Intel</button>
</div></section><footer>footer</footer>'''


@pytest.fixture
def site(tmp_path: Path):
    root = tmp_path / 'public_html'
    (root / 'app').mkdir(parents=True)
    (root / 'index.html').write_text(PAGE)
    (root / 'releases.json').write_text('stable')
    stage = tmp_path / ('.beta-' + RELEASE)
    stage.mkdir()
    for suffix in INSTALLERS:
        (stage / (PREFIX + suffix)).write_bytes(suffix.encode())
    (stage / (PREFIX + 'windows-x64.exe.sig')).write_text('signature')
    return tmp_path, stage, root / 'index.html'


def test_complete_beta_and_rollback(site, capsys):
    root, stage, index = site
    publish(root, RELEASE, 'prepare')
    assert not stage.exists()
    assert len(capsys.readouterr().out.splitlines()) == 4
    assert index.read_text() == PAGE
    publish(root, RELEASE, 'activate')
    page = index.read_text()
    assert 'Запущено бета-тестирование веб-версии и облачной синхронизации по специальным приглашениям.' in page
    assert page.startswith('<div>stable</div>') and page.endswith('<footer>footer</footer>')
    for suffix in INSTALLERS:
        assert f'href="/app/beta/{RELEASE}/{PREFIX}{suffix}"' in page
    assert (index.parent / 'releases.json').read_text() == 'stable'
    folder = index.parent / 'app/beta'
    mac = json.loads((folder / 'update_manifest.json').read_text())
    latest = json.loads((folder / 'latest.json').read_text())
    assert HEADING in page and PREVIOUS_HEADING not in page
    assert latest['version'] == mac['version'] == '6.0.3'
    assert latest['notes'] == mac['notes']
    assert mac['notes'].startswith('Обновление 6.0 beta 3\n\n')
    for key, suffix in [('macos_arm', 'macos-arm64.zip'), ('macos_intel', 'macos-intel.zip')]:
        assert mac[key]['version'] == mac['version']
        assert mac[key]['sha256'] == hashlib.sha256(suffix.encode()).hexdigest()
        assert mac[key]['size'] == len(suffix)
        assert mac[key]['url'].endswith('/beta/' + RELEASE + '/' + PREFIX + suffix)
    win = json.loads((folder / 'latest.json').read_text())['platforms']['windows-x86_64']
    assert win['signature'] == 'signature'
    assert win['url'].endswith('/beta/' + RELEASE + '/' + PREFIX + 'windows-x64.exe')
    publish(root, RELEASE, 'rollback')
    assert not (folder / 'latest.json').exists()
    assert not (folder / 'update_manifest.json').exists()
    assert index.read_text() == PAGE


def test_incomplete_upload_does_not_replace_downloads(site):
    root, stage, index = site
    file = next(stage.iterdir())
    file.rename(file.with_name(file.name + '.part'))
    with pytest.raises(ValueError, match='Incomplete'):
        publish(root, RELEASE, 'prepare')
    publish(root, RELEASE, 'cleanup')
    assert not stage.exists()
    assert index.read_text() == PAGE


def test_rollback_preserves_later_site_edits(site):
    root, _, index = site
    publish(root, RELEASE, 'prepare')
    publish(root, RELEASE, 'activate')
    index.write_text('edited')
    with pytest.raises(ValueError, match='Site changed'):
        publish(root, RELEASE, 'rollback')
    assert index.read_text() == 'edited'


def test_login_stays_in_header_outside_collapsible_menu_after_beta_update():
    from scripts.site_login import LINK, add_login

    header = '<head>  </head><header class="site-header"><nav>Downloads</nav></header>'
    page = add_login(header + PAGE)
    assert add_login(page) == page
    assert page.count(LINK) == 1
    assert page.index('</nav>') < page.index(LINK) < page.index('</header>')
    from scripts.desktop_beta_site import render
    assert LINK in render(page, RELEASE)
