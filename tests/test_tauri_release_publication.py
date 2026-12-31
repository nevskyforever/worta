"""Offline publication checks. All programs and hosted files live in tmp_path."""

import hashlib
import json
import os
import shutil
import subprocess
import zipfile
from pathlib import Path

import pytest


ROOT = Path(__file__).resolve().parents[1]
VERSION = '6.0.12'
REVISION = 'a' * 40
LEGACY = 'nfproject/public_html/app/update_manifest.json'
CURRENT = 'worta/public_html/app/update_manifest.json'
CATALOG = 'worta/public_html/releases.json'


def executable(path, commands):
    path.write_text('#!/bin/bash\nset -eu\n' + commands, encoding='utf-8')
    path.chmod(0o700)


@pytest.fixture()
def publication(tmp_path, request):
    version = getattr(request, 'param', VERSION)
    scripts = tmp_path / 'scripts'
    scripts.mkdir()
    for name in ('release-tauri-local.sh', 'verify-tauri-artifact.py', 'update-release-manifest.py',
                 'create-legacy-manifest.py', 'create-worta-releases-manifest.py'):
        shutil.copyfile(ROOT / 'scripts' / name, scripts / name)
    executable(scripts / 'git', f'echo {REVISION}')
    executable(scripts / 'node', f'echo {version}')
    executable(scripts / 'verify-tauri-macos-app.sh', 'test -d "$1"')
    executable(scripts / 'curl', r"""
echo "$*" >> "$HOSTED/requests"
while [ "$1" != --output ]; do shift; done
case "$3" in
  https://nfproject.ru/app/update_manifest.json) file=nfproject/public_html/app/update_manifest.json ;;
  https://worta.ru/app/update_manifest.json) file=worta/public_html/app/update_manifest.json ;;
  https://worta.ru/releases.json) file=worta/public_html/releases.json ;;
  *) exit 90 ;;
esac
cp "$HOSTED/$file" "$2"
""")
    executable(scripts / 'upload-release.sh', r"""
file="${SSH_UPLOAD_DIR#/home/n/nevskyfore/}/$2"
echo "$file" >> "$HOSTED/uploads"
if [ "$2" = "$FAIL_UPLOAD" ]; then exit 91; fi
cp "$1" "$HOSTED/$file"
""")
    (scripts / 'maintenance').mkdir()
    (scripts / 'maintenance/register_diagnostics_release.py').write_text(r"""
import os
import sys
from pathlib import Path

hosted = Path(os.environ['HOSTED'])
previous_upload = (hosted / 'uploads').read_text().splitlines()[-1]
with (hosted / 'registrations').open('a') as log:
    print(previous_upload, *sys.argv[1:], file=log)
if os.environ['FAIL_DIAGNOSTICS'] == '1':
    sys.exit(93)
""")
    config = tmp_path / 'frontend/src-tauri/tauri.conf.json'
    config.parent.mkdir(parents=True)
    config.write_text('{}')
    for arch, cpu in [('arm', 'aarch64'), ('intel', 'x86_64')]:
        target = tmp_path / '.tauri-build-workspaces' / arch / 'frontend/src-tauri/target'
        (target / f'{cpu}-apple-darwin/release/bundle/macos/worta.app').mkdir(parents=True)
        base = tmp_path / f'build-tauri-{arch}/nfprogress-tauri-mac-{arch}-{version}'
        base.parent.mkdir()
        Path(f'{base}.dmg').write_bytes(b'fixture')
        with zipfile.ZipFile(f'{base}.zip', 'w') as archive:
            archive.writestr('package/SOURCE_CODE.txt', f'Ревизия сборки: {REVISION}\n')

    hosted = tmp_path / 'hosted'
    hosted.mkdir()
    (hosted / 'uploads').touch()
    for path in (LEGACY, CURRENT):
        (hosted / path).parent.mkdir(parents=True)
        data = (ROOT / 'update_manifest.json').read_text(encoding='utf-8')
        if path == CURRENT:
            data = data.replace('https://nfproject.ru/', 'https://worta.ru/')
        (hosted / path).write_text(data, encoding='utf-8')
    current = json.loads((hosted / CURRENT).read_text(encoding='utf-8'))
    releases = [
        {'platform': name.replace('_', '-'), 'status': 'available',
         'version': current[name]['version'], 'url': current[name]['url']}
        for name in ('windows', 'macos_arm', 'macos_intel')
    ]
    (hosted / CATALOG).write_text(json.dumps({'schema_version': 1, 'releases': releases}))
    shutil.copyfile(ROOT / 'update_manifest.json', tmp_path / 'update_manifest.json')

    def publish(arch='arm', fail_upload='', upload=True, heading='6.0', fail_diagnostics=False):
        result = subprocess.run(
            ['bash', str(scripts / 'release-tauri-local.sh'), arch], cwd=tmp_path,
            capture_output=True, text=True, timeout=15, env={
                'PATH': str(scripts) + os.pathsep + os.environ['PATH'],
                'HOME': str(tmp_path), 'TMPDIR': str(tmp_path), 'HOSTED': str(hosted),
                'FAIL_UPLOAD': fail_upload, 'NFPROGRESS_TAURI_REUSE_ARTIFACT': '1',
                'FAIL_DIAGNOSTICS': '1' if fail_diagnostics else '0',
                'NFPROGRESS_TAURI_RELEASE_UPLOAD': '1' if upload else '0',
                'RELEASE_NOTES': f'Обновление {heading}\n\nТест',
            },
        )
        assert not (tmp_path / '.release-tauri-manifest.lock').exists()
        assert not list(tmp_path.glob('nfprogress-legacy-manifest.*'))
        return result

    return hosted, publish


def test_qualification_without_upload_never_requests_manifests(publication):
    hosted, publish = publication
    result = publish(upload=False)
    assert result.returncode == 0, result.stderr
    assert not (hosted / 'requests').exists()
    assert not (hosted / 'registrations').exists()
    assert (hosted / 'uploads').read_text() == ''


@pytest.mark.parametrize('path', [LEGACY, CURRENT, CATALOG])
@pytest.mark.parametrize('fault', ['missing', 'invalid-json', 'invalid-schema'])
def test_unreadable_or_incomplete_manifest_prevents_every_upload(publication, path, fault):
    hosted, publish = publication
    file = hosted / path
    if fault == 'missing':
        file.unlink()
    elif fault == 'invalid-json':
        file.write_text('{')
    else:
        data = json.loads(file.read_text(encoding='utf-8'))
        if path == CATALOG:
            data['releases'][1] = data['releases'][0]
        else:
            del data['macos_intel']['sha256']
        file.write_text(json.dumps(data))
    assert publish().returncode != 0
    assert (hosted / 'uploads').read_text() == ''


def test_failed_archive_upload_cannot_publish_links(publication):
    hosted, publish = publication
    name = f'nfprogress-mac-arm-{VERSION}.zip'
    assert publish(fail_upload=name).returncode == 91
    assert (hosted / 'uploads').read_text().splitlines() == ['worta/public_html/app/' + name]
    assert not (hosted / 'registrations').exists()


@pytest.mark.parametrize('publication', ['6.1.1-beta.1'], indirect=True)
def test_prerelease_does_not_register_for_stable_diagnostics(publication):
    hosted, publish = publication
    result = publish(heading='6.1.1-beta.1', fail_upload='update_manifest.json')
    assert result.returncode == 91
    assert not (hosted / 'registrations').exists()


@pytest.mark.parametrize('publication', ['6.1.1'], indirect=True)
def test_diagnostics_failure_stops_all_manifests_before_retry(publication):
    hosted, publish = publication
    name = 'worta/public_html/app/nfprogress-mac-arm-6.1.1.zip'
    assert publish(heading='6.1.1', fail_diagnostics=True).returncode == 93
    assert (hosted / 'uploads').read_text().splitlines() == [name]
    result = publish(heading='6.1.1')
    assert result.returncode == 0, result.stderr
    assert (hosted / 'registrations').read_text().splitlines() == [
        f'{name} --revision {REVISION} --version 6.1.1',
    ] * 2
    assert (hosted / 'uploads').read_text().splitlines()[-1] == CATALOG


def test_catalog_generation_failure_also_prevents_archive_upload(publication):
    hosted, publish = publication
    script = hosted.parent / 'scripts/create-worta-releases-manifest.py'
    script.write_text('raise SystemExit(92)\n')
    assert publish().returncode == 92
    assert (hosted / 'uploads').read_text() == ''


def test_unpublished_catalog_rows_are_preserved(publication):
    hosted, publish = publication
    path = hosted / CATALOG
    data = json.loads(path.read_text(encoding='utf-8'))
    data['releases'][0].update(status='preparing', url=None)
    data['releases'][2].update(status='unavailable', version=None, url=None)
    path.write_text(json.dumps(data))
    result = publish()
    assert result.returncode == 0, result.stderr
    after = json.loads(path.read_text(encoding='utf-8'))
    assert after['releases'][::2] == data['releases'][::2]


def test_both_architectures_preserve_other_platforms_and_both_windows_generations(publication):
    hosted, publish = publication

    def read(path):
        return json.loads((hosted / path).read_text(encoding='utf-8'))

    def catalog():
        return {row['platform']: row for row in read(CATALOG)['releases']}

    assert read(LEGACY)['windows'] != read(CURRENT)['windows']
    registrations = []
    for arch, other in [('arm', 'intel'), ('intel', 'arm')]:
        previous = {path: read(path) for path in (LEGACY, CURRENT)}
        old_catalog = catalog()
        result = publish(arch)
        assert result.returncode == 0, result.stderr
        name = f'nfprogress-mac-{arch}-{VERSION}.zip'
        artifact = 'worta/public_html/app/' + name
        registrations.append(f'{artifact} --revision {REVISION} --version {VERSION}')
        assert (hosted / 'registrations').read_text().splitlines() == registrations
        flat = LEGACY.replace('.json', '_legacy.json')
        uploads = (hosted / 'uploads').read_text().splitlines()[-5:]
        assert uploads[0] == artifact and set(uploads[1:]) == {CURRENT, LEGACY, flat, CATALOG}
        for path, before in previous.items():
            after = read(path)
            for platform in ['windows', f'macos_{other}']:
                assert after[platform] == before[platform]
            row = after[f'macos_{arch}']
            assert row['url'] == 'https://worta.ru/app/' + name
            assert row['sha256'] == hashlib.sha256((hosted / artifact).read_bytes()).hexdigest()
            assert row['size'] == (hosted / artifact).stat().st_size
            assert row['version'] == VERSION
            assert catalog()[f'macos-{arch}']['url'] == row['url']
        for platform in ['windows', f'macos-{other}']:
            assert catalog()[platform] == old_catalog[platform]
        for platform in ('windows', 'macos_arm', 'macos_intel'):
            assert read(flat)[platform + '_url'] == read(LEGACY)[platform]['url']


def test_package_number_cannot_replace_the_public_release_heading(publication):
    hosted, publish = publication
    result = publish(heading=VERSION)
    assert result.returncode != 0
    assert 'Обновление 6.0»' in result.stderr
    assert (hosted / 'uploads').read_text() == ''
