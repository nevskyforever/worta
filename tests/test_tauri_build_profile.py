import json
import shutil
import subprocess
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
PROFILE_SCRIPT = ROOT / 'scripts' / 'apply-tauri-build-profile.mjs'


def test_beta_guard_rejects_stable_and_inconsistent_sources_without_writing(tmp_path):
    scripts = tmp_path / 'scripts'
    scripts.mkdir()
    guard = scripts / 'sync-tauri-versions.mjs'
    shutil.copyfile(ROOT / 'scripts' / guard.name, guard)
    config = tmp_path / 'frontend/src-tauri/tauri.conf.json'
    config.parent.mkdir(parents=True)
    for engine_version, tauri_version, allowed in (
        ('6.0.9', '6.0.9', True),
        ('6.0.10', '6.0.9', False),
        ('6.0.9', '6.0.10', False),
        ('6.0.10', '6.0.10', False),
    ):
        (tmp_path / 'engine.py').write_text(f'version = "{engine_version}"\n', encoding='utf-8')
        original = json.dumps({'version': tauri_version})
        config.write_text(original, encoding='utf-8')
        result = subprocess.run(['node', str(guard), '--check-beta'], capture_output=True, text=True)
        assert (result.returncode == 0) is allowed, result.stderr
        if not allowed:
            assert 'beta channel' in result.stderr
        assert config.read_text(encoding='utf-8') == original


def test_test_profile_overlay_is_distinct_and_production_overlay_is_unchanged(tmp_path):
    config_path = tmp_path / 'tauri.conf.json'
    original = {
        'productName': 'worta',
        'identifier': 'app.nfprogress.tracker',
        'app': {'windows': [{'title': 'nfprogress'}]},
    }
    config_path.write_text(json.dumps(original), encoding='utf-8')

    subprocess.run(
        ['node', str(PROFILE_SCRIPT), str(config_path), 'test'],
        check=True,
    )
    test_config = json.loads(config_path.read_text(encoding='utf-8'))
    assert test_config['productName'] == 'worta'
    assert test_config['identifier'] == 'app.nfprogress.tracker.test'
    assert test_config['app']['windows'][0]['title'] == 'worta Test'

    config_path.write_text(json.dumps(original), encoding='utf-8')
    subprocess.run(
        ['node', str(PROFILE_SCRIPT), str(config_path), 'production'],
        check=True,
    )
    assert json.loads(config_path.read_text(encoding='utf-8')) == original
