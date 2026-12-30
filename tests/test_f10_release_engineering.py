import json
import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def test_stable_windows_qualification_and_release_builds_use_the_same_cloud_settings():
    import yaml

    for name in ('build', 'release-qualification', 'f11-windows-qualification'):
        workflow = yaml.safe_load((ROOT / f'.github/workflows/{name}.yml').read_text())
        builds = [
            '\n'.join(step.get('run', '') for step in job['steps'])
            for job in workflow['jobs'].values()
            if any('npx tauri build' in step.get('run', '') for step in job['steps'])
        ]
        assert len(builds) == 1
        setup = builds[0].split('npx tauri build', 1)[0]
        assert "-like '6.*'" in setup
        for key, value in (
            ('NFPROGRESS_BUILD_PROFILE', 'production'),
            ('VITE_API_BASE_URL', 'https://app.worta.ru'),
            ('VITE_DESKTOP_CLOUD', '1'),
            ('VITE_DESKTOP_BETA', '0'),
        ):
            assert f"$env:{key} = '{value}'" in setup or f"'{key}={value}' >> $env:GITHUB_ENV" in setup


def test_f10_fixture_is_documentation_only_and_has_all_target_architectures():
    fixture = json.loads(
        (ROOT / "docs/frontend-migration/examples/F10_proposed_manifest_sequence.example.json")
        .read_text(encoding="utf-8")
    )
    assert fixture["purpose"].startswith("documentation fixture only")
    assert set(fixture["transition_release"]["helper"]) == {
        "windows-x86_64", "darwin-aarch64", "darwin-x86_64",
    }
    assert set(fixture["transition_release"]["installer"]) == {
        "windows-x86_64", "darwin-aarch64", "darwin-x86_64",
    }
    assert all(
        value["sha256"] == "REPLACE_WITH_SHA256"
        for group in ("helper", "installer")
        for value in fixture["transition_release"][group].values()
    )


def test_f10_workflow_is_manual_and_publish_job_is_protected():
    workflow = (ROOT / ".github/workflows/build.yml").read_text(encoding="utf-8")
    assert "publish_production:" in workflow
    assert "github.event_name == 'workflow_dispatch'" in workflow
    assert "${{ inputs.publish_production }}" in workflow
    assert "name: nfprogress-production" in workflow

    qualification = (ROOT / ".github/workflows/release-qualification.yml").read_text(
        encoding="utf-8"
    )
    assert re.search(r"^on:\n  workflow_dispatch:", qualification, re.MULTILINE)
    assert "gh release" not in qualification
    assert "update_manifest" not in qualification


def test_f10_signing_script_is_fail_closed_and_keeps_credentials_external():
    script = (ROOT / "scripts/sign-notarize-macos.sh").read_text(encoding="utf-8")
    assert "APPLE_SIGNING_IDENTITY" in script
    assert "APPLE_NOTARY_PROFILE" in script
    assert "codesign --verify --deep --strict" in script
    assert "xcrun notarytool submit" in script
    assert "xcrun stapler staple" in script
    assert "spctl --assess" in script
    assert "TAURI_SIGNING_PRIVATE_KEY" not in script

    windows_script = (ROOT / "scripts/sign-windows-artifacts.ps1").read_text(
        encoding="utf-8"
    )
    assert "WINDOWS_CERTIFICATE_BASE64" in windows_script
    assert "WINDOWS_CERTIFICATE_PASSWORD" in windows_script
    assert "WINDOWS_TIMESTAMP_URL" in windows_script
    assert "signtool sign" in windows_script
    assert "Get-AuthenticodeSignature" in windows_script
    workflow = (ROOT / ".github/workflows/build.yml").read_text(encoding="utf-8")
    assert "Sign Windows executable and installer" in workflow
    assert "Publication is required for a release dispatch" in workflow


def test_f10_identity_and_data_root_contracts_are_stable():
    config = json.loads(
        (ROOT / "frontend/src-tauri/tauri.conf.json").read_text(encoding="utf-8")
    )
    assert config["productName"] == "worta"
    assert config["identifier"] == "app.nfprogress.tracker"
    assert "externalBin" not in config["bundle"]

    rust = (ROOT / "frontend/src-tauri/src/lib.rs").read_text(encoding="utf-8")
    assert 'join("nfprogress")' in rust
    assert 'home.join("Documents").join("nfprogress")' in rust
    assert '"migration_required: legacy_data_detected"' in rust


def test_release_workflow_requires_all_three_platform_artifacts():
    workflow = (ROOT / ".github/workflows/build.yml").read_text(encoding="utf-8")
    assert "for arch in arm intel; do" in workflow
    assert '"$GITHUB_SHA"' in workflow
    assert "Validated Windows x64, macOS ARM, and macOS Intel release builds." in workflow


def test_telegram_receipts_fail_closed_and_allow_safe_reruns(tmp_path):
    """Exercise the workflow shell against absent, sent, and uncertain receipts."""
    import os
    import subprocess
    import yaml

    workflow = yaml.safe_load((ROOT / '.github/workflows/build.yml').read_text())
    steps = workflow['jobs']['publish_release']['steps']
    script = next(step['run'] for step in steps if step.get('id') == 'telegram_receipt')
    fake_bin = tmp_path / 'bin'
    fake_bin.mkdir()
    gh = fake_bin / 'gh'
    gh.write_text('''#!/bin/sh
if [ "$1 $2" = "release view" ]; then
  case "$RECEIPT_STATE" in
    new) exit 1 ;;
    missing) echo '{"assets":[]}' ;;
    *) echo '{"assets":[{"name":"telegram-receipt.json"}]}' ;;
  esac
elif [ "$1 $2" = "release download" ]; then
  mkdir -p "$RUNNER_TEMP/telegram-receipt"
  if [ "$RECEIPT_STATE" = sent ]; then
    echo '{"version":"5.3.12","status":"sent","message_id":123}' > "$RUNNER_TEMP/telegram-receipt/telegram-receipt.json"
  else
    echo '{"version":"5.3.12","status":"pending"}' > "$RUNNER_TEMP/telegram-receipt/telegram-receipt.json"
  fi
elif [ "$1" = api ]; then
  :
else
  exit 1
fi
''')
    gh.chmod(0o755)
    for state, expected, output in (
        ('new', 0, 'already_sent=false'),
        ('sent', 0, 'already_sent=true'),
        ('pending', 1, 'indeterminate'),
        ('missing', 1, 'no Telegram receipt'),
    ):
        work = tmp_path / state
        work.mkdir()
        output_file = work / 'output'
        env = dict(os.environ, PATH=f'{fake_bin}:{os.environ["PATH"]}',
                   RUNNER_TEMP=str(work), GITHUB_OUTPUT=str(output_file),
                   GITHUB_REPOSITORY='owner/repo', APP_VERSION='5.3.12',
                   RECEIPT_STATE=state)
        result = subprocess.run(['bash', '-e', '-c', script], env=env,
                                text=True, capture_output=True)
        assert result.returncode == expected, (state, result.stderr)
        text = output_file.read_text() if output_file.exists() else result.stderr
        assert output in text

    edit_step = next(step for step in steps
                     if step.get('name') == 'Update existing Telegram post without resending')
    assert edit_step['if'] == "steps.telegram_receipt.outputs.already_sent == 'true'"
    assert '/editMessageText' in edit_step['run']
    assert 'message_id=${message_id}' in edit_step['run']


def test_release_requires_existing_tag_and_cleans_temporary_actions_artifact():
    workflow = (ROOT / ".github/workflows/build.yml").read_text(encoding="utf-8")
    assert "--verify-tag" in workflow
    assert "--target \"${{ steps.release_provenance.outputs.tag_sha }}\"" not in workflow
    assert "retention-days: 1" in workflow
    cleanup = workflow.split("\n  cleanup_artifacts:\n", 1)[1]
    assert "if: ${{ needs.publish_release.result == 'success' }}" in cleanup
    assert "actions: write" in workflow


def test_release_requires_hosting_and_telegram_confirmation_without_repeated_asset_downloads():
    import subprocess
    import yaml

    workflow = yaml.safe_load((ROOT / ".github/workflows/build.yml").read_text())
    steps = workflow["jobs"]["publish_release"]["steps"]
    positions = {step["name"]: index for index, step in enumerate(steps)}
    hosting = positions["Verify published release and hosting"]
    telegram = positions["Confirm Telegram publication"]
    assert hosting < positions["Update existing Telegram post without resending"] < telegram
    assert hosting < positions["Notify Telegram channel"] < telegram
    for step in (steps[hosting], steps[telegram]):
        assert "if" not in step
        assert not step.get("continue-on-error", False)
        subprocess.run(["bash", "-n"], input=step["run"], text=True, check=True)

    assert '.digest == $digest' in steps[hosting]["run"]
    assert "gh release download" not in steps[hosting]["run"]
    assert "--head" in steps[hosting]["run"]
    assert 'download_hosted "https://worta.ru/app/$name" "$verified/$name"' not in (
        steps[hosting]["run"].split("for name in latest.json", 1)[0]
    )
    assert '.status == "sent"' in steps[telegram]["run"]
    assert ".message_id" in steps[telegram]["run"]


def test_desktop_release_notes_and_telegram_use_versioned_user_facing_format():
    workflow = (ROOT / ".github/workflows/build.yml").read_text(encoding="utf-8")
    agents = (ROOT / "AGENTS.md").read_text(encoding="utf-8")
    runbook = (ROOT / "docs/DEVELOPMENT_RUNBOOK.md").read_text(encoding="utf-8")

    assert '$header = "Обновление $version"' in workflow
    assert '$releaseNotes = "$header`n`n$releaseNotes"' in workflow
    assert '$telegramMessage = "$header`n`n$telegramMessage"' in workflow
    assert '$telegramMessage = $releaseNotes' in workflow
    assert "does not match $version" in workflow
    assert "Обновление [версия]" in agents
    assert "## Текст Desktop-релиза" in runbook
    assert workflow.count("docs/DEVELOPMENT_RUNBOOK.md") == 2


def test_host_inspection_stops_without_macos_and_selects_windows_build_or_reuse(tmp_path):
    import hashlib
    import os
    import subprocess
    import yaml

    workflow = yaml.safe_load((ROOT / '.github/workflows/build.yml').read_text())
    script = next(step['run'] for step in workflow['jobs']['inspect_host']['steps']
                  if step.get('id') == 'inspect')
    fake_bin = tmp_path / 'bin'
    fake_bin.mkdir()
    commands = {
        'node': 'echo 5.3.12',
        'git': '[ "$SCENARIO" != missing_tag ] || exit 1; echo 1111111111111111111111111111111111111111',
        'unzip': 'exit 0',
        'python3': 'exit 0',
        'gh': '''case "$*" in
          *"/runs/42")
            sha=1111111111111111111111111111111111111111
            [ "$SCENARIO" != reuse_wrong_sha ] || sha=invalid
            printf '{"event":"workflow_dispatch","head_branch":"main","head_repository":{"full_name":"owner/repo"},"head_sha":"%s","path":".github/workflows/build.yml","conclusion":"failure"}' "$sha" ;;
          *"/runs/42/jobs?per_page=100")
            echo '{"jobs":[{"name":"Build Tauri/NSIS release","conclusion":"success"}]}' ;;
          *"/runs/42/artifacts")
            expired=false
            [ "$SCENARIO" != reuse_expired ] || expired=true
            printf '{"artifacts":[{"name":"tauri-windows-5.3.12","expired":%s}]}' "$expired" ;;
          *"release view"*)
            case "$SCENARIO" in
              released|release_mismatch) printf '{"assets":[{"name":"nfprogress-windows-x86_64-5.3.12-setup.exe","digest":"sha256:%s"},{"name":"provenance.txt","digest":"sha256:%s"}]}' "$RELEASE_HASH" "$PROVENANCE_HASH" ;;
              *) exit 1 ;;
            esac ;;
          *"release download"*) printf 'commit_sha=1111111111111111111111111111111111111111\\n' > "$RUNNER_TEMP/host-inspection/provenance.txt" ;;
          *"attestation verify"*) echo "$*" >> "$CALLS"; [ "$SCENARIO" != untrusted ] ;;
          *) exit 1 ;;
        esac''',
        'curl': '''echo curl >> "$CALLS"
        output=""; url=""; code=0
        while [ "$#" -gt 0 ]; do
          case "$1" in
            -o|--output) shift; output="$1" ;;
            --write-out) shift; code=1 ;;
            https://*) url="$1" ;;
          esac
          shift
        done
        case "$url:$SCENARIO" in
          *mac-arm*:missing_mac) exit 22 ;;
          *setup.exe:missing_windows|*setup.exe:reuse_*) printf 404; exit 0 ;;
        esac
        [ -z "$output" ] || printf test-payload > "$output"
        [ "$code" -eq 0 ] || printf 200
        exit 0''',
    }
    for name, body in commands.items():
        path = fake_bin / name
        path.write_text('#!/bin/sh\n' + body + '\n')
        path.chmod(0o755)
    for scenario in ('missing_tag', 'missing_mac', 'missing_windows', 'hosted', 'untrusted', 'released', 'release_mismatch',
                     'reuse_ok', 'reuse_expired', 'reuse_wrong_sha'):
        work = tmp_path / scenario
        work.mkdir()
        output = work / 'output'
        payload_hash = hashlib.sha256(b'test-payload').hexdigest()
        provenance_hash = hashlib.sha256(
            b'commit_sha=1111111111111111111111111111111111111111\n'
        ).hexdigest()
        env = dict(os.environ, PATH=f'{fake_bin}:{os.environ["PATH"]}',
                   RUNNER_TEMP=str(work), GITHUB_OUTPUT=str(output),
                   GITHUB_REPOSITORY='owner/repo', SCENARIO=scenario,
                   WINDOWS_RUN_ID='42' if scenario.startswith('reuse_') else '',
                   CALLS=str(work / 'calls'), SIGN_WINDOWS='false',
                   RELEASE_HASH='0' * 64 if scenario == 'release_mismatch' else payload_hash,
                   PROVENANCE_HASH=provenance_hash)
        result = subprocess.run(['bash', '-c', script], env=env, text=True,
                                capture_output=True)
        if scenario == 'missing_tag':
            assert result.returncode != 0
            assert 'Required release tag v5.3.12 is missing' in result.stdout
            assert not (work / 'calls').exists()
            assert not output.exists()
        elif scenario == 'missing_mac':
            assert result.returncode != 0 and 'Required macOS' in result.stderr
        elif scenario.startswith('reuse_'):
            assert (result.returncode == 0) == (scenario == 'reuse_ok'), result.stderr
            assert ('windows_run_id=42' in output.read_text()) == (scenario == 'reuse_ok')
        elif scenario in ('untrusted', 'release_mismatch'):
            assert result.returncode != 0
            assert not output.exists() or 'windows_available=true' not in output.read_text()
        else:
            assert result.returncode == 0, result.stderr
            flag = 'false' if scenario == 'missing_windows' else 'true'
            assert f'windows_available={flag}' in output.read_text()
            if scenario == 'hosted':
                assert '--source-digest 1111111111111111111111111111111111111111' in (work / 'calls').read_text()


def test_release_dispatch_accepts_only_descendants_with_non_product_changes(tmp_path):
    import os
    import subprocess
    import yaml

    workflow = yaml.safe_load((ROOT / '.github/workflows/build.yml').read_text())
    steps = workflow['jobs']['inspect_host']['steps']
    policy = next(step['run'] for step in steps if step.get('id') == 'source_policy')

    def git(*args):
        return subprocess.check_output(['git', *args], cwd=tmp_path, text=True).strip()

    def commit(path):
        file = tmp_path / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text('change')
        git('add', path)
        git('commit', '-qm', path)
        return git('rev-parse', 'HEAD')

    git('init', '-q')
    git('config', 'user.name', 'test')
    git('config', 'user.email', 'test@example.invalid')
    script = tmp_path / 'scripts/sync-tauri-versions.mjs'
    script.parent.mkdir()
    script.write_text("console.log('1.2.3')")
    git('add', 'scripts')
    base = commit('engine.py')
    tag = commit('release.txt')
    git('tag', '-a', 'v1.2.3', '-m', 'release')

    def allowed(sha, digest='a' * 64):
        env = dict(os.environ, GITHUB_SHA=sha, TAG_SHA=tag, ARM_SHA256=digest, INTEL_SHA256='b' * 64)
        return subprocess.run(['bash', '-c', policy], cwd=tmp_path, env=env).returncode == 0

    assert allowed(tag)
    assert not allowed(base)
    assert not allowed(tag, 'bad')
    for path in ('AGENTS.md', '.github/workflows/build.yml', 'frontend/src/pages/Hub.spec.ts',
                 'tests/test_release.py', 'docs/DEVELOPMENT_RUNBOOK.md'):
        assert allowed(commit(path))
    for path in ('frontend/src/pages/Hub.vue', 'frontend/package-lock.json',
                 'frontend/src-tauri/tauri.conf.json', 'scripts/build-tauri-local.sh'):
        git('checkout', '-q', '--detach', tag)
        assert not allowed(commit(path))
