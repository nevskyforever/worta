"""Desktop needs libsodium WebAssembly for both key setup and unlock."""
import json
from pathlib import Path


def test_desktop_allows_wasm_without_javascript_eval():
    path = Path(__file__).resolve().parents[1] / 'frontend/src-tauri/tauri.conf.json'
    policy = json.loads(path.read_text(encoding='utf-8'))['app']['security']['csp']
    scripts, = [rule.split()[1:] for rule in policy.split(';')
                if rule.strip().startswith('script-src ')]
    assert "'wasm-unsafe-eval'" in scripts
    assert "'unsafe-eval'" not in scripts
