import os
import subprocess
import textwrap
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def _write_executable(path: Path, content: str) -> None:
    path.write_text(textwrap.dedent(content).lstrip(), encoding='utf-8')
    path.chmod(0o755)


def _touch_release(path: Path, timestamp: int) -> None:
    path.write_bytes(b'release')
    os.utime(path, (timestamp, timestamp))


def test_prune_release_hosting_keeps_three_newest_versions_per_platform(tmp_path):
    release_dir = tmp_path / 'release-hosting'
    release_dir.mkdir()
    for timestamp, version in enumerate(('1.0.0', '1.1.0', '1.2.0', '1.3.0'), start=1):
        installer = release_dir / f'nfprogress-windows-x86_64-{version}-setup.exe'
        _touch_release(installer, timestamp)
        _touch_release(Path(f'{installer}.sig'), timestamp)
        _touch_release(release_dir / f'nfprogress-mac-arm-{version}.zip', timestamp)
        _touch_release(release_dir / f'nfprogress-mac-intel-{version}.zip', timestamp)
    (release_dir / 'update_manifest.json').write_text('{}', encoding='utf-8')

    bin_dir = tmp_path / 'bin'
    bin_dir.mkdir()
    _write_executable(
        bin_dir / 'ssh',
        '''
        #!/bin/bash
        set -euo pipefail
        command="${!#}"
        exec bash -c "$command"
        ''',
    )
    key_path = tmp_path / 'test-key'
    key_path.write_text('test key\n', encoding='utf-8')

    result = subprocess.run(
        [str(ROOT / 'scripts' / 'prune-release-hosting.sh')],
        cwd=ROOT,
        env=os.environ | {
            'PATH': f'{bin_dir}{os.pathsep}{os.environ["PATH"]}',
            'SSH_UPLOAD_KEY_PATH': str(key_path),
            'SSH_UPLOAD_DIR': str(release_dir),
        },
        text=True,
        capture_output=True,
        check=False,
    )

    assert result.returncode == 0, result.stdout + result.stderr
    for prefix, suffix in (
        ('nfprogress-windows-x86_64-', '-setup.exe'),
        ('nfprogress-mac-arm-', '.zip'),
        ('nfprogress-mac-intel-', '.zip'),
    ):
        assert sorted(path.name for path in release_dir.glob(f'{prefix}*{suffix}')) == [
            f'{prefix}1.1.0{suffix}',
            f'{prefix}1.2.0{suffix}',
            f'{prefix}1.3.0{suffix}',
        ]
    assert not (release_dir / 'nfprogress-windows-x86_64-1.0.0-setup.exe.sig').exists()
    assert (release_dir / 'update_manifest.json').is_file()


def test_versions_not_timestamps_and_keep_published_exceptions(tmp_path):
    from scripts.maintenance.release_retention import plan
    for v in (1, 2, 3, 10, 11):
        _touch_release(tmp_path / f'nfprogress-mac-arm-6.0.{v}.zip', 100-v)
    (tmp_path / 'latest.json').write_text('{"url":"https://worta.ru/app/nfprogress-mac-arm-6.0.1.zip"}')
    assert [p.name for p in plan(tmp_path, 3)] == ['nfprogress-mac-arm-6.0.2.zip']


def test_retention_rejects_bad_manifests_symlinks_and_wrong_publication(tmp_path):
    import pytest
    from scripts.maintenance.release_retention import plan
    manifest = tmp_path / 'update_manifest.json'
    manifest.write_text('{')
    with pytest.raises(ValueError):
        plan(tmp_path, 3)
    manifest.write_text('{}')
    with pytest.raises(ValueError):
        plan(tmp_path, 3, '6.0.14')
    (tmp_path / 'nfprogress-mac-arm-6.0.1.zip').symlink_to(manifest)
    with pytest.raises(ValueError):
        plan(tmp_path, 3)


def test_pruning_follows_release_verification_and_telegram():
    import yaml
    steps = yaml.safe_load((ROOT / '.github/workflows/build.yml').read_text())['jobs']['publish_release']['steps']
    assert steps[-2]['name'] == 'Confirm Telegram publication'
    assert 'prune-release-hosting.sh' in steps[-1]['run']
    assert steps[-1]['env']['NFPROGRESS_RELEASE_KEEP_COUNT'] == '3'


def test_beta_retains_complete_sets_and_never_touches_stable_bridge(tmp_path):
    from scripts.maintenance.release_retention import beta_plan
    root = tmp_path / 'app'
    beta = root / 'beta'
    folders = []
    for n in range(1, 6):
        d = beta / (str(n) * 40 + '-123-1')
        d.mkdir(parents=True)
        for platform in ('macos-arm64.zip', 'macos-intel.zip', 'windows-x64.exe', 'windows-x64.exe.sig'):
            (d / f'worta-6.0.0-beta.{n}-{platform}').write_bytes(b'data')
        folders.append(d)
    (beta / '6.0.12').mkdir()
    (beta / 'latest.json').write_text('{"url":"/app/beta/' + folders[0].name + '/file.exe"}')
    assert beta_plan(root, 3) == sorted(folders[1].iterdir())


def test_beta_same_version_ordered_by_run_and_checked_against_site(tmp_path):
    import pytest
    from scripts.maintenance.release_retention import beta_plan
    root = tmp_path / 'app'
    folders = []
    for run in (9, 10, 11, 12):
        d = root / 'beta' / (str(15 - run) * 40 + f'-{run}-1')
        d.mkdir(parents=True)
        for platform in ('macos-arm64.zip', 'macos-intel.zip', 'windows-x64.exe', 'windows-x64.exe.sig'):
            (d / f'worta-6.0.0-beta.9-{platform}').write_bytes(b'data')
        folders.append(d)
    with pytest.raises(ValueError):
        beta_plan(root, 3, folders[-1].name)
    (tmp_path / 'index.html').write_text(' '.join(
        f'<a href="/app/beta/{p.parent.name}/{p.name}">' for p in folders[-1].iterdir() if p.suffix != '.sig'))
    assert beta_plan(root, 3, folders[-1].name) == sorted(folders[0].iterdir())
    with pytest.raises(ValueError):
        beta_plan(root, 3, folders[0].name)
