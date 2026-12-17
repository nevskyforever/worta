import json
import sys

import pytest

from scripts.maintenance import vps_disk_guard as guard


def capacity():
    return dict(device=3, fsid=9, available=guard.RESERVE + 128 * guard.MIB,
                free_inodes=1100, total_inodes=10_000)


def test_preflight_leaves_both_reserves_at_peak():
    now = capacity()
    assert guard.preflight(now, 128, 100, 32, 50)['growth_bytes'] == 32 * guard.MIB
    for drop in (dict(available=now['available'] - 1), dict(free_inodes=1099)):
        with pytest.raises(ValueError, match='projected peak'):
            guard.preflight(now | drop, 128, 100, 32, 50)


@pytest.mark.parametrize('budgets', [(0, 100, 0, 0), (10, 0, 0, 0), (10, 10, -1, 0),
                                     (10, 10, 1, -1), (10, 10, 11, 1), (10, 10, 1, 11)])
def test_invalid_budgets_are_rejected(budgets):
    with pytest.raises(ValueError):
        guard.preflight(capacity(), *budgets)


def test_postflight_checks_actual_growth_even_with_ample_free_space():
    now = capacity()
    before = guard.preflight(now, 128, 100, 32, 50)
    at_limit = now | dict(available=now['available'] - 32 * guard.MIB, free_inodes=1050)
    assert guard.postflight(at_limit, before)['used_inodes_delta'] == 50
    for drop in (dict(available=at_limit['available'] - 1), dict(free_inodes=1049)):
        with pytest.raises(ValueError, match='growth exceeds budget'):
            guard.postflight(at_limit | drop, before)
    released = guard.postflight(now | dict(available=now['available'] + 100), before)
    assert released['used_bytes_delta'] == -100


def test_postflight_rejects_foreign_or_invalid_baseline():
    now = capacity()
    before = guard.preflight(now, 128, 100, 32, 50)
    for invalid in (None, {}, before | dict(growth_bytes=True), before | dict(growth_inodes=-1)):
        with pytest.raises(ValueError, match='invalid preflight'):
            guard.postflight(now, invalid)
    for key in ('fsid', 'device', 'total_inodes'):
        with pytest.raises(ValueError, match='filesystem changed'):
            guard.postflight(now | {key: 123}, before)


def test_cli_round_trip_and_failure_exit_status(monkeypatch, capsys):
    monkeypatch.setattr(guard, 'snapshot', lambda path: capacity())
    monkeypatch.setattr(sys, 'argv', ['guard', 'before', '--peak-mib', '128', '--peak-inodes', '100',
                                     '--growth-mib', '32', '--growth-inodes', '50'])
    assert guard.main() == 0
    baseline = capsys.readouterr().out.strip()
    monkeypatch.setattr(sys, 'argv', ['guard', 'after', '--baseline', baseline])
    assert guard.main() == 0
    assert json.loads(capsys.readouterr().out)['used_bytes_delta'] == 0
    monkeypatch.setattr(sys, 'argv', ['guard', 'after', '--baseline', 'not JSON'])
    assert guard.main() == 1
    assert 'failed' in capsys.readouterr().err


def test_shared_hosting_isolates_release_from_other_tenants(tmp_path, monkeypatch, capsys):
    root = tmp_path / 'worta'
    (root / 'public_html' / 'app').mkdir(parents=True)
    shared = dict(device=root.stat().st_dev, fsid=9, total_inodes=167763968,
                  free_inodes=126007798, available=110397616128)
    monkeypatch.setattr(guard, 'snapshot', lambda path: shared.copy())
    command = ['guard', '--path', str(root), '--shared-hosting']
    monkeypatch.setattr(sys, 'argv', command + ['before', '--peak-mib', '1024', '--peak-inodes', '128',
                                               '--growth-mib', '896', '--growth-inodes', '64'])
    assert guard.main() == 0
    baseline = capsys.readouterr().out.strip()
    stage = root / '.beta-release'
    stage.mkdir()
    (stage / 'installer.exe').write_bytes(b'installer')
    (stage / 'installer.exe.sig').write_bytes(b'signature')
    # Reproduce the full-partition deltas observed during beta 3 upload.
    shared['free_inodes'] -= 123
    shared['available'] -= 29921280
    monkeypatch.setattr(sys, 'argv', command + ['after', '--baseline', baseline])
    assert guard.main() == 0
    result = json.loads(capsys.readouterr().out)
    assert result['filesystem_inodes_delta'] == 123 and result['used_inodes_delta'] == 3
    assert result['filesystem_bytes_delta'] == 29921280

    # Growth in worta is still rejected if another tenant frees space.
    shared['free_inodes'] += 200
    for index in range(62):
        (stage / f'part-{index}').touch()
    assert guard.main() == 1
    assert '65 inodes' in capsys.readouterr().err


def test_hosting_reserves_scope_and_growth_are_enforced():
    now = capacity() | dict(hosting_root=17, hosting_inodes=78, hosting_bytes=135168)
    before = guard.preflight(now, 128, 100, 32, 50)
    for change in (dict(available=guard.RESERVE - 1), dict(free_inodes=999),
                   dict(hosting_root=22), dict(hosting_bytes=now['hosting_bytes'] + 32 * guard.MIB + 1)):
        with pytest.raises(ValueError):
            guard.postflight(now | change, before)
    with pytest.raises(ValueError, match='invalid preflight'):
        guard.postflight(capacity(), before)
    with pytest.raises(ValueError, match='invalid preflight'):
        guard.postflight(now, guard.preflight(capacity(), 128, 100, 32, 50))


def test_hosting_usage_counts_links_once_and_does_not_follow_symlinks(tmp_path):
    root = tmp_path / 'worta'
    root.mkdir()
    payload = root / 'installer'
    payload.write_bytes(b'archive')
    (root / 'alias').hardlink_to(payload)
    (root / 'outside').symlink_to(tmp_path, target_is_directory=True)
    device = root.stat().st_dev
    usage = guard.hosting_usage(root, device)
    assert usage['hosting_inodes'] == 3
    assert usage['hosting_bytes'] == sum(
        item.lstat().st_blocks * 512 for item in (root, payload, root / 'outside'))
    with pytest.raises(ValueError, match='invalid hosting'):
        guard.hosting_usage(root / 'outside', device)
    with pytest.raises(ValueError, match='invalid hosting'):
        guard.hosting_usage(root, device + 1)
