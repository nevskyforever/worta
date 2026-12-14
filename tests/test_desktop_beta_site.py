from pathlib import Path

import pytest

from scripts.desktop_beta_site import HEADING, INSTALLERS, PREFIX, publish

RELEASE = 'a' * 40 + '-120-1'
PAGE = f'''<div>stable</div><div>{HEADING}<p>pending</p></div>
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
    return tmp_path, stage, root / 'index.html'


def test_complete_beta_and_rollback(site, capsys):
    root, stage, index = site
    publish(root, RELEASE, 'prepare')
    assert not stage.exists()
    assert len(capsys.readouterr().out.splitlines()) == 3
    assert index.read_text() == PAGE
    publish(root, RELEASE, 'activate')
    page = index.read_text()
    assert page.startswith('<div>stable</div>') and page.endswith('<footer>footer</footer>')
    for suffix in INSTALLERS:
        assert f'href="/app/beta/{RELEASE}/{PREFIX}{suffix}"' in page
    assert (index.parent / 'releases.json').read_text() == 'stable'
    publish(root, RELEASE, 'rollback')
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
